/**
 * Security tests for dividend funding.
 *
 * An issuer seeds the distributor token account with the published total.
 * The program comment tells the issuer to do this with a normal token transfer.
 * Another wallet can then send extra tokens of the same mint into that account.
 * The extra tokens must not lock the published payout.
 * The issuer must be able to mark the distribution ready without a further deposit.
 * An investor must be able to claim one allocation.
 * A transfer admin must be able to reclaim the other allocation.
 */

import * as anchor from "@coral-xyz/anchor";
import { AnchorProvider, Program, BN, utils } from "@coral-xyz/anchor";
import { Dividends } from "../../target/types/dividends";
import {
  mintTo,
  transfer,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { assert } from "chai";
import { MintHelper } from "../helpers/mint_helper";
import { solToLamports, topUpWallet } from "../utils";
import {
  BalanceTree,
  toBytes32Array,
} from "../../app/src/merkle-distributor/utils";
import { findClaimStatusKey } from "../../app/src/merkle-distributor";
import { claim, createDistributor } from "./utils";
import {
  TestEnvironment,
  TestEnvironmentParams,
} from "../helpers/test_environment";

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

testCases.forEach(({ tokenProgramId, programName }) => {
  describe(`extra payment tokens do not lock dividends for ${programName}`, () => {
    const provider = AnchorProvider.env();
    const connection = provider.connection;
    anchor.setProvider(provider);
    const commitment = "confirmed";

    const dividendsProgram = anchor.workspace.Dividends as Program<Dividends>;
    const decimals = 6;
    let mintKeypair: Keypair;
    let distributor: PublicKey;
    let bump: number;
    let baseKey: Keypair;
    let mintHelper: MintHelper;
    let distributorATA: PublicKey;
    let signer: Keypair;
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
    let signerATA: PublicKey;
    let reclaimerWallet: Keypair;
    let transferAdmin: Keypair;

    const investorAmount = new BN(400_000);
    const reclaimedAmount = new BN(600_000);
    const totalClaimAmount = investorAmount.add(reclaimedAmount);
    const numNodes = new BN(2);
    const extraAmount = 1n;

    beforeEach(async () => {
      testEnvironment = new TestEnvironment(testEnvironmentParams);
      await testEnvironment.setupAccessControl();
      signer = testEnvironment.contractAdmin;
      transferAdmin = testEnvironment.transferAdmin;
      reclaimerWallet = Keypair.generate();

      await topUpWallet(connection, signer.publicKey, solToLamports(2));
      await topUpWallet(connection, transferAdmin.publicKey, solToLamports(1));
      await topUpWallet(
        connection,
        reclaimerWallet.publicKey,
        solToLamports(1)
      );

      ({ mintKeypair, mintHelper, baseKey, distributor, bump, distributorATA } =
        await createDistributor(
          connection,
          decimals,
          signer,
          dividendsProgram.programId,
          tokenProgramId,
          commitment
        ));

      signerATA = await mintHelper.createAssociatedTokenAccount(
        signer.publicKey,
        signer
      );
      await mintTo(
        connection,
        signer,
        mintKeypair.publicKey,
        signerATA,
        signer,
        BigInt(totalClaimAmount.toString()),
        [],
        { commitment },
        tokenProgramId
      );
    });

    it("pays published allocations after an unprivileged extra transfer", async () => {
      const investor = Keypair.generate();
      const otherInvestor = Keypair.generate();
      const attacker = Keypair.generate();
      await topUpWallet(connection, investor.publicKey, solToLamports(1));
      await topUpWallet(connection, attacker.publicKey, solToLamports(1));

      const tree = new BalanceTree([
        { account: investor.publicKey, amount: investorAmount },
        { account: otherInvestor.publicKey, amount: reclaimedAmount },
      ]);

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
              signer.publicKey
            )[0],
          accessControl:
            testEnvironment.accessControlHelper.accessControlPubkey,
          securityMint: testEnvironment.mintKeypair.publicKey,
          payer: signer.publicKey,
          systemProgram: SystemProgram.programId,
        })
        .signers([signer, baseKey])
        .rpc({ commitment });

      const [reclaimerPubkey] = findReclaimerKey(
        testEnvironment.accessControlHelper.accessControlPubkey,
        dividendsProgram.programId
      );

      await dividendsProgram.methods
        .proposeReclaimer(reclaimerWallet.publicKey)
        .accountsStrict({
          reclaimer: reclaimerPubkey,
          accessControl:
            testEnvironment.accessControlHelper.accessControlPubkey,
          authorityWalletRole:
            testEnvironment.accessControlHelper.walletRolePDA(
              signer.publicKey
            )[0],
          securityMint: testEnvironment.mintKeypair.publicKey,
          authority: signer.publicKey,
          payer: signer.publicKey,
          systemProgram: SystemProgram.programId,
        })
        .signers([signer])
        .rpc({ commitment });

      await dividendsProgram.methods
        .acceptReclaimerOwnership()
        .accountsStrict({
          reclaimer: reclaimerPubkey,
          accessControl:
            testEnvironment.accessControlHelper.accessControlPubkey,
          securityMint: testEnvironment.mintKeypair.publicKey,
          newOwner: reclaimerWallet.publicKey,
          systemProgram: SystemProgram.programId,
        })
        .signers([reclaimerWallet])
        .rpc({ commitment });

      // The issuer moves the full published total with a normal token transfer.
      await transfer(
        connection,
        signer,
        signerATA,
        distributorATA,
        signer,
        BigInt(totalClaimAmount.toString()),
        [],
        { commitment },
        tokenProgramId
      );

      const seeded = await mintHelper.getAccount(distributorATA);
      assert.equal(seeded.amount, BigInt(totalClaimAmount.toString()));

      const issuerAfterSeed = await mintHelper.getAccount(signerATA);
      assert.equal(issuerAfterSeed.amount, 0n);

      // The attacker has no distributor role. The attacker holds one base unit.
      const attackerATA = await mintHelper.createAssociatedTokenAccount(
        attacker.publicKey,
        attacker
      );
      await mintTo(
        connection,
        signer,
        mintKeypair.publicKey,
        attackerATA,
        signer,
        extraAmount,
        [],
        { commitment },
        tokenProgramId
      );
      await transfer(
        connection,
        attacker,
        attackerATA,
        distributorATA,
        attacker,
        extraAmount,
        [],
        { commitment },
        tokenProgramId
      );

      const afterDonation = await mintHelper.getAccount(distributorATA);
      assert.equal(
        afterDonation.amount,
        BigInt(totalClaimAmount.toString()) + extraAmount
      );

      const investorATA = mintHelper.getAssocciatedTokenAddress(
        investor.publicKey
      );
      const claimProof = tree.getProof(0, investor.publicKey, investorAmount);
      let investorPaid = false;
      try {
        await claim(
          dividendsProgram,
          new BN(0),
          investorAmount,
          claimProof,
          investor,
          distributor,
          mintHelper,
          signer,
          tokenProgramId,
          commitment
        );
        investorPaid = true;
      } catch (_error) {
        investorPaid = false;
      }
      if (!investorPaid) {
        const investorBeforePayout = await mintHelper.getAccount(investorATA);
        assert.equal(investorBeforePayout.amount, 0n);
        const stillLocked = await mintHelper.getAccount(distributorATA);
        assert.equal(stillLocked.amount, afterDonation.amount);
      }

      const reclaimIndex = new BN(1);
      const reclaimProof = tree.getProof(
        reclaimIndex.toNumber(),
        otherInvestor.publicKey,
        reclaimedAmount
      );
      const [claimPubkey, claimBump] = findClaimStatusKey(
        reclaimIndex,
        distributor,
        dividendsProgram.programId
      );
      const reclaimerATA = getAssociatedTokenAddressSync(
        mintKeypair.publicKey,
        reclaimerWallet.publicKey,
        false,
        tokenProgramId
      );
      await mintHelper.createAssociatedTokenAccount(
        reclaimerWallet.publicKey,
        transferAdmin
      );
      let reclaimerPaid = false;
      try {
        await dividendsProgram.methods
          .reclaimDividends(
            claimBump,
            reclaimIndex,
            reclaimedAmount,
            reclaimProof.map((p) => toBytes32Array(p))
          )
          .accountsStrict({
            distributor,
            reclaimer: reclaimerPubkey,
            claimStatus: claimPubkey,
            from: distributorATA,
            to: reclaimerATA,
            target: otherInvestor.publicKey,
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
        reclaimerPaid = true;
      } catch (_error) {
        reclaimerPaid = false;
      }
      if (!reclaimerPaid) {
        const reclaimerBeforePayout = await mintHelper.getAccount(reclaimerATA);
        assert.equal(reclaimerBeforePayout.amount, 0n);
        const stillLocked = await mintHelper.getAccount(distributorATA);
        assert.equal(
          stillLocked.amount,
          investorPaid
            ? afterDonation.amount - BigInt(investorAmount.toString())
            : afterDonation.amount
        );
      }

      // The account already holds the published total. No further deposit is required.
      if (!investorPaid || !reclaimerPaid) {
        try {
          await dividendsProgram.methods
            .fundDividends(new BN(0))
            .accountsStrict({
              distributor,
              mint: mintKeypair.publicKey,
              from: signerATA,
              to: distributorATA,
              funder: signer.publicKey,
              payer: signer.publicKey,
              tokenProgram: tokenProgramId,
            })
            .signers([signer])
            .rpc({ commitment });
        } catch (error) {
          assert.fail(
            `Funding must succeed when the distributor balance is already at least the published total. ${error}`
          );
        }

        const issuerAfterFund = await mintHelper.getAccount(signerATA);
        assert.equal(issuerAfterFund.amount, 0n);

        const readyDistributor =
          await dividendsProgram.account.merkleDistributor.fetch(distributor);
        assert.isTrue(readyDistributor.readyToClaim);
      }

      if (!investorPaid) {
        await claim(
          dividendsProgram,
          new BN(0),
          investorAmount,
          claimProof,
          investor,
          distributor,
          mintHelper,
          signer,
          tokenProgramId,
          commitment
        );
      }

      const investorAccount = await mintHelper.getAccount(investorATA);
      assert.equal(investorAccount.amount, BigInt(investorAmount.toString()));

      if (!reclaimerPaid) {
        await dividendsProgram.methods
          .reclaimDividends(
            claimBump,
            reclaimIndex,
            reclaimedAmount,
            reclaimProof.map((p) => toBytes32Array(p))
          )
          .accountsStrict({
            distributor,
            reclaimer: reclaimerPubkey,
            claimStatus: claimPubkey,
            from: distributorATA,
            to: reclaimerATA,
            target: otherInvestor.publicKey,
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
      }

      const reclaimerAccount = await mintHelper.getAccount(reclaimerATA);
      assert.equal(reclaimerAccount.amount, BigInt(reclaimedAmount.toString()));

      const distributorAfterPayout = await mintHelper.getAccount(
        distributorATA
      );
      const paidOut =
        BigInt(investorAmount.toString()) + BigInt(reclaimedAmount.toString());
      assert.isTrue(
        afterDonation.amount - distributorAfterPayout.amount >= paidOut
      );

      const afterClaims =
        await dividendsProgram.account.merkleDistributor.fetch(distributor);
      assert.equal(
        afterClaims.totalAmountClaimed.toString(),
        totalClaimAmount.toString()
      );
    });
  });
});
