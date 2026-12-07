import * as anchor from "@coral-xyz/anchor";
import { AnchorProvider, BN, Program, utils } from "@coral-xyz/anchor";
import {
  ACCOUNT_SIZE,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createInitializeAccount3Instruction,
  createTransferCheckedInstruction,
  getAccount,
  mintTo,
} from "@solana/spl-token";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { assert } from "chai";
import { Dividends } from "../../target/types/dividends";
import { findClaimStatusKey } from "../../app/src/merkle-distributor";
import {
  BalanceTree,
  toBytes32Array,
} from "../../app/src/merkle-distributor/utils";
import { MintHelper } from "../helpers/mint_helper";
import {
  TestEnvironment,
  TestEnvironmentParams,
} from "../helpers/test_environment";
import { solToLamports, topUpWallet } from "../utils";
import { claim, createDistributor } from "./utils";

type TestCase = {
  tokenProgramId: PublicKey;
  programName: string;
};

const testCases: TestCase[] = [
  { tokenProgramId: TOKEN_PROGRAM_ID, programName: "SPL Token" },
  { tokenProgramId: TOKEN_2022_PROGRAM_ID, programName: "SPL Token 2022" },
];

const findReclaimerKey = (
  accessControl: PublicKey,
  programId: PublicKey
): [PublicKey, number] => {
  return PublicKey.findProgramAddressSync(
    [utils.bytes.utf8.encode("reclaimer"), accessControl.toBytes()],
    programId
  );
};

// The System Program address is the default public key.
// InitializeAccount3 stores that address as the token account owner.
// The owner does not sign this instruction.
async function createSystemOwnedTokenAccount(
  connection: anchor.web3.Connection,
  payer: Keypair,
  mint: PublicKey,
  tokenProgramId: PublicKey,
  commitment: anchor.web3.Commitment
): Promise<PublicKey> {
  const tokenAccount = Keypair.generate();
  const lamports = await connection.getMinimumBalanceForRentExemption(
    ACCOUNT_SIZE
  );
  const transaction = new Transaction().add(
    SystemProgram.createAccount({
      fromPubkey: payer.publicKey,
      newAccountPubkey: tokenAccount.publicKey,
      space: ACCOUNT_SIZE,
      lamports,
      programId: tokenProgramId,
    }),
    createInitializeAccount3Instruction(
      tokenAccount.publicKey,
      mint,
      SystemProgram.programId,
      tokenProgramId
    )
  );
  await sendAndConfirmTransaction(
    connection,
    transaction,
    [payer, tokenAccount],
    {
      commitment,
    }
  );
  return tokenAccount.publicKey;
}

testCases.forEach(({ tokenProgramId, programName }) => {
  describe(`reclaim-unset-reclaimer for ${programName}`, () => {
    const provider = AnchorProvider.env();
    const connection = provider.connection;
    anchor.setProvider(provider);
    const commitment = "confirmed";

    const dividendsProgram = anchor.workspace.Dividends as Program<Dividends>;
    const decimals = 6;
    const ipfsHash =
      "QmQ9Q5Q6Q7Q8Q9QaQbQcQdQeQfQgQhQiQjQkQlQmQnQoQpQqQrQsQtQuQvQwQxQy";

    const testEnvironmentParams: TestEnvironmentParams = {
      mint: {
        decimals: 6,
        name: "XYZ Token",
        symbol: "XYZ",
        uri: "https://example.com",
      },
      initialSupply: 1_000_000_000_000,
      maxHolders: 10000,
      maxTotalSupply: 100_000_000_000_000,
    };

    let testEnvironment: TestEnvironment;
    let contractAdmin: Keypair;
    let transferAdmin: Keypair;
    let proposedReclaimer: Keypair;
    let mintKeypair: Keypair;
    let mintHelper: MintHelper;
    let baseKey: Keypair;
    let distributor: PublicKey;
    let bump: number;
    let distributorATA: PublicKey;
    let funderATA: PublicKey;

    beforeEach(async () => {
      testEnvironment = new TestEnvironment(testEnvironmentParams);
      await testEnvironment.setupAccessControl();
      contractAdmin = testEnvironment.contractAdmin;
      transferAdmin = testEnvironment.transferAdmin;
      proposedReclaimer = Keypair.generate();

      await topUpWallet(
        connection,
        proposedReclaimer.publicKey,
        solToLamports(1)
      );

      ({ mintKeypair, mintHelper, baseKey, distributor, bump, distributorATA } =
        await createDistributor(
          connection,
          decimals,
          contractAdmin,
          dividendsProgram.programId,
          tokenProgramId,
          commitment
        ));

      funderATA = await mintHelper.createAssociatedTokenAccount(
        contractAdmin.publicKey,
        contractAdmin
      );
    });

    it("keeps every allocation for the claimant when the reclaimer wallet is the default public key", async () => {
      const firstClaimant = Keypair.generate();
      const secondClaimant = Keypair.generate();
      await topUpWallet(connection, firstClaimant.publicKey, solToLamports(1));
      await topUpWallet(connection, secondClaimant.publicKey, solToLamports(1));

      const firstAmount = new BN(400_000);
      const secondAmount = new BN(600_000);
      const totalClaimAmount = firstAmount.add(secondAmount);
      const numNodes = new BN(2);
      const leaves = [
        { account: firstClaimant.publicKey, amount: firstAmount },
        { account: secondClaimant.publicKey, amount: secondAmount },
      ];
      const tree = new BalanceTree(leaves);

      await mintTo(
        connection,
        contractAdmin,
        mintKeypair.publicKey,
        funderATA,
        contractAdmin,
        BigInt(totalClaimAmount.toString()),
        [],
        { commitment },
        tokenProgramId
      );

      await dividendsProgram.methods
        .newDistributor(
          bump,
          toBytes32Array(tree.getRoot()),
          totalClaimAmount,
          numNodes,
          ipfsHash
        )
        .accountsStrict({
          base: baseKey.publicKey,
          distributor,
          mint: mintKeypair.publicKey,
          authorityWalletRole:
            testEnvironment.accessControlHelper.walletRolePDA(
              contractAdmin.publicKey
            )[0],
          accessControl:
            testEnvironment.accessControlHelper.accessControlPubkey,
          securityMint: testEnvironment.mintKeypair.publicKey,
          payer: contractAdmin.publicKey,
          systemProgram: SystemProgram.programId,
        })
        .signers([contractAdmin, baseKey])
        .rpc({ commitment });

      const [reclaimerPubkey] = findReclaimerKey(
        testEnvironment.accessControlHelper.accessControlPubkey,
        dividendsProgram.programId
      );

      // The first proposal creates the reclaimer account.
      // It stores only the proposed wallet.
      await dividendsProgram.methods
        .proposeReclaimer(proposedReclaimer.publicKey)
        .accountsStrict({
          reclaimer: reclaimerPubkey,
          accessControl:
            testEnvironment.accessControlHelper.accessControlPubkey,
          authorityWalletRole:
            testEnvironment.accessControlHelper.walletRolePDA(
              contractAdmin.publicKey
            )[0],
          securityMint: testEnvironment.mintKeypair.publicKey,
          authority: contractAdmin.publicKey,
          payer: contractAdmin.publicKey,
          systemProgram: SystemProgram.programId,
        })
        .signers([contractAdmin])
        .rpc({ commitment });

      const reclaimerData = await dividendsProgram.account.reclaimer.fetch(
        reclaimerPubkey
      );
      assert.isTrue(
        reclaimerData.walletAddress.equals(PublicKey.default),
        "active reclaimer wallet is the default public key"
      );
      assert.isTrue(
        (reclaimerData.proposedWalletAddress as PublicKey).equals(
          proposedReclaimer.publicKey
        ),
        "proposal stores the new wallet"
      );
      assert.isFalse(
        proposedReclaimer.publicKey.equals(transferAdmin.publicKey),
        "transfer admin is not the proposed reclaimer"
      );
      assert.isFalse(
        proposedReclaimer.publicKey.equals(PublicKey.default),
        "proposed wallet is not the default public key"
      );

      await dividendsProgram.methods
        .fundDividends(totalClaimAmount)
        .accounts({
          distributor,
          mint: mintKeypair.publicKey,
          from: funderATA,
          to: distributorATA,
          funder: contractAdmin.publicKey,
          payer: contractAdmin.publicKey,
          tokenProgram: tokenProgramId,
        })
        .signers([contractAdmin])
        .rpc({ commitment });

      const funded = await getAccount(
        connection,
        distributorATA,
        commitment,
        tokenProgramId
      );
      assert.equal(funded.amount, BigInt(totalClaimAmount.toString()));

      const systemOwnedAccount = await createSystemOwnedTokenAccount(
        connection,
        transferAdmin,
        mintKeypair.publicKey,
        tokenProgramId,
        commitment
      );
      const systemOwnedBefore = await getAccount(
        connection,
        systemOwnedAccount,
        commitment,
        tokenProgramId
      );
      assert.isTrue(
        systemOwnedBefore.owner.equals(SystemProgram.programId),
        "destination owner is the System Program"
      );
      assert.equal(systemOwnedBefore.amount, BigInt(0));

      const claimants = [
        { claimant: firstClaimant, amount: firstAmount },
        { claimant: secondClaimant, amount: secondAmount },
      ];

      let reclaimedCount = 0;
      for (const [index, leaf] of claimants.entries()) {
        const proof = tree.getProof(
          index,
          leaf.claimant.publicKey,
          leaf.amount
        );
        const [claimPubkey, claimBump] = findClaimStatusKey(
          new BN(index),
          distributor,
          dividendsProgram.programId
        );
        try {
          await dividendsProgram.methods
            .reclaimDividends(
              claimBump,
              new BN(index),
              leaf.amount,
              proof.map((item) => toBytes32Array(item))
            )
            .accountsStrict({
              distributor,
              reclaimer: reclaimerPubkey,
              claimStatus: claimPubkey,
              from: distributorATA,
              to: systemOwnedAccount,
              target: leaf.claimant.publicKey,
              payer: transferAdmin.publicKey,
              mint: mintKeypair.publicKey,
              authorityWalletRole:
                testEnvironment.accessControlHelper.walletRolePDA(
                  transferAdmin.publicKey
                )[0],
              accessControl:
                testEnvironment.accessControlHelper.accessControlPubkey,
              authority: transferAdmin.publicKey,
              systemProgram: SystemProgram.programId,
              tokenProgram: tokenProgramId,
            })
            .signers([transferAdmin])
            .rpc({ commitment });
          reclaimedCount += 1;
        } catch (error) {
          const claimStatus = await connection.getAccountInfo(
            claimPubkey,
            commitment
          );
          assert.equal(
            claimStatus,
            null,
            "a refused reclaim must not leave a claim status account"
          );
          assert.ok(error);
        }
      }

      const distributorAfterReclaim = await getAccount(
        connection,
        distributorATA,
        commitment,
        tokenProgramId
      );
      const systemOwnedAfter = await getAccount(
        connection,
        systemOwnedAccount,
        commitment,
        tokenProgramId
      );

      if (reclaimedCount > 0) {
        assert.equal(
          systemOwnedAfter.amount,
          BigInt(totalClaimAmount.toString()),
          "reclaim sent the full funded balance"
        );
        assert.equal(distributorAfterReclaim.amount, BigInt(0));

        for (const [index, leaf] of claimants.entries()) {
          const proof = tree.getProof(
            index,
            leaf.claimant.publicKey,
            leaf.amount
          );
          let claimFailed = false;
          try {
            await claim(
              dividendsProgram,
              new BN(index),
              leaf.amount,
              proof,
              leaf.claimant,
              distributor,
              mintHelper,
              transferAdmin,
              tokenProgramId,
              commitment
            );
          } catch (error) {
            claimFailed = true;
            assert.ok(error);
          }
          assert.isTrue(claimFailed, "claimant claim must fail after reclaim");
          const claimantAta = mintHelper.getAssocciatedTokenAddress(
            leaf.claimant.publicKey
          );
          const claimantAccount = await getAccount(
            connection,
            claimantAta,
            commitment,
            tokenProgramId
          );
          assert.equal(claimantAccount.amount, BigInt(0));
        }

        const receiverAta = await mintHelper.createAssociatedTokenAccount(
          transferAdmin.publicKey,
          transferAdmin
        );
        let transferOutFailed = false;
        try {
          const moveOut = new Transaction().add(
            createTransferCheckedInstruction(
              systemOwnedAccount,
              mintKeypair.publicKey,
              receiverAta,
              SystemProgram.programId,
              totalClaimAmount.toNumber(),
              decimals,
              [],
              tokenProgramId
            )
          );
          await sendAndConfirmTransaction(
            connection,
            moveOut,
            [transferAdmin],
            {
              commitment,
            }
          );
        } catch (error) {
          transferOutFailed = true;
          assert.ok(error);
        }
        assert.isTrue(
          transferOutFailed,
          "System Program cannot sign the transfer out"
        );
        const stillStuck = await getAccount(
          connection,
          systemOwnedAccount,
          commitment,
          tokenProgramId
        );
        assert.equal(stillStuck.amount, BigInt(totalClaimAmount.toString()));
        assert.fail(
          "reclaim moved the funded balance to a System Program token account and blocked both claimants"
        );
      }

      assert.equal(reclaimedCount, 0);
      assert.equal(
        distributorAfterReclaim.amount,
        BigInt(totalClaimAmount.toString())
      );
      assert.equal(systemOwnedAfter.amount, BigInt(0));

      const reclaimerAfter = await dividendsProgram.account.reclaimer.fetch(
        reclaimerPubkey
      );
      assert.isTrue(reclaimerAfter.walletAddress.equals(PublicKey.default));

      for (const [index, leaf] of claimants.entries()) {
        const proof = tree.getProof(
          index,
          leaf.claimant.publicKey,
          leaf.amount
        );
        await claim(
          dividendsProgram,
          new BN(index),
          leaf.amount,
          proof,
          leaf.claimant,
          distributor,
          mintHelper,
          transferAdmin,
          tokenProgramId,
          commitment
        );
        const claimantAta = mintHelper.getAssocciatedTokenAddress(
          leaf.claimant.publicKey
        );
        const claimantAccount = await getAccount(
          connection,
          claimantAta,
          commitment,
          tokenProgramId
        );
        assert.equal(claimantAccount.amount, BigInt(leaf.amount.toString()));
      }

      const distributorAfterClaims = await getAccount(
        connection,
        distributorATA,
        commitment,
        tokenProgramId
      );
      assert.equal(distributorAfterClaims.amount, BigInt(0));
    });
  });
});
