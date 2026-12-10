import * as anchor from "@coral-xyz/anchor";
import { assert } from "chai";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";

import {
  TestEnvironment,
  TestEnvironmentParams,
} from "../helpers/test_environment";
import { Tokenlock } from "../../target/types/tokenlock";
import { Roles } from "../helpers/access-control_helper";
import { fromDaysToSeconds } from "../helpers/datetime";
import { getNowTs } from "../helpers/clock_helper";
import {
  createReleaseSchedule,
  getTimelockAccountData,
  initializeTokenlock,
  MAX_RELEASE_DELAY,
  mintReleaseSchedule,
} from "../helpers/tokenlock_helper";
import { createAccount, solToLamports } from "../utils";

// These tests fail while the program protects only the escrow address stored
// on the access-control account. They pass when every escrow that was
// registered stays protected, and when a new escrow can replace the stored
// address only after the previous escrow balance is zero.
describe("lockup escrow stays protected after the stored address changes", () => {
  const lockedAmount = 1_000_000;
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

  const tokenlockProgram = anchor.workspace
    .Tokenlock as anchor.Program<Tokenlock>;
  let testEnvironment: TestEnvironment;
  let issuerAdmin: Keypair;
  let issuerWalletRole: PublicKey;
  let tokenlockDataPubkey: PublicKey;
  let escrowOwnerPubkey: PublicKey;
  let escrowAccount: PublicKey;
  let reserveAdminTokenAccount: PublicKey;
  const investorWallet = Keypair.generate();

  async function openTokenlock(): Promise<{
    tokenlockDataPubkey: PublicKey;
    escrowOwnerPubkey: PublicKey;
    escrowAccount: PublicKey;
  }> {
    // A second airdrop to the same wallet can fail on the local validator.
    // The test wallet pays the rent for each token-lock account.
    const provider = anchor.AnchorProvider.env();
    await provider.sendAndConfirm(
      new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: provider.wallet.publicKey,
          toPubkey: issuerAdmin.publicKey,
          lamports: solToLamports(20),
        })
      )
    );
    const space = 1 * 1024 * 1024;
    const tokenlockData = await createAccount(
      testEnvironment.connection,
      issuerAdmin,
      space,
      tokenlockProgram.programId
    );
    const [escrowOwner] = PublicKey.findProgramAddressSync(
      [
        Buffer.from("tokenlock"),
        testEnvironment.mintKeypair.publicKey.toBuffer(),
        tokenlockData.toBuffer(),
      ],
      tokenlockProgram.programId
    );
    const escrow =
      await testEnvironment.mintHelper.createAssociatedTokenAccount(
        escrowOwner,
        issuerAdmin,
        true
      );
    await initializeTokenlock(
      tokenlockProgram,
      new anchor.BN(MAX_RELEASE_DELAY),
      new anchor.BN(100),
      tokenlockData,
      escrow,
      testEnvironment.transferRestrictionsHelper.transferRestrictionDataPubkey,
      testEnvironment.mintKeypair.publicKey,
      issuerWalletRole,
      testEnvironment.accessControlHelper.accessControlPubkey,
      issuerAdmin
    );
    return {
      tokenlockDataPubkey: tokenlockData,
      escrowOwnerPubkey: escrowOwner,
      escrowAccount: escrow,
    };
  }

  before(async () => {
    testEnvironment = new TestEnvironment(testEnvironmentParams);
    await testEnvironment.setupAccessControl();
    await testEnvironment.setupTransferRestrictions();
    await testEnvironment.mintToReserveAdmin();

    issuerAdmin = testEnvironment.reserveAdmin;
    // Contract Admin can grant the other issuer roles. One wallet then holds
    // Contract Admin and Reserve Admin, which is the pair this attack uses.
    await testEnvironment.accessControlHelper.grantRole(
      issuerAdmin.publicKey,
      Roles.ContractAdmin,
      testEnvironment.contractAdmin
    );
    await testEnvironment.accessControlHelper.grantRole(
      issuerAdmin.publicKey,
      Roles.WalletsAdmin,
      testEnvironment.contractAdmin
    );
    issuerWalletRole = testEnvironment.accessControlHelper.walletRolePDA(
      issuerAdmin.publicKey
    )[0];

    const firstLockup = await openTokenlock();
    tokenlockDataPubkey = firstLockup.tokenlockDataPubkey;
    escrowOwnerPubkey = firstLockup.escrowOwnerPubkey;
    escrowAccount = firstLockup.escrowAccount;

    // Mint into the escrow is allowed only after the access-control account
    // stores that escrow address. Deploy sets this address before investors
    // receive a schedule.
    await testEnvironment.transferRestrictionsHelper.setLockupEscrowAccount(
      escrowAccount,
      tokenlockDataPubkey,
      issuerWalletRole,
      issuerAdmin
    );
    await testEnvironment.accessControlHelper.setLockupEscrowAccount(
      escrowAccount,
      tokenlockDataPubkey,
      issuerAdmin
    );

    const scheduleId = await createReleaseSchedule(
      tokenlockProgram,
      tokenlockDataPubkey,
      2,
      new anchor.BN(fromDaysToSeconds(365)),
      0,
      new anchor.BN(fromDaysToSeconds(30)),
      testEnvironment.accessControlHelper.accessControlPubkey,
      issuerWalletRole,
      issuerAdmin
    );
    assert.typeOf(scheduleId, "number");

    const nowTs = await getNowTs(testEnvironment.connection);
    const mintResult = await mintReleaseSchedule(
      testEnvironment.connection,
      tokenlockProgram,
      new anchor.BN(lockedAmount),
      new anchor.BN(nowTs),
      Number(scheduleId),
      [],
      tokenlockDataPubkey,
      escrowAccount,
      escrowOwnerPubkey,
      investorWallet.publicKey,
      issuerAdmin,
      issuerWalletRole,
      testEnvironment.accessControlHelper.accessControlPubkey,
      testEnvironment.mintKeypair.publicKey,
      testEnvironment.accessControlProgram.programId
    );
    assert.isUndefined(
      mintResult.error,
      `mint release schedule failed: ${mintResult.error}`
    );

    reserveAdminTokenAccount =
      testEnvironment.mintHelper.getAssocciatedTokenAddress(
        issuerAdmin.publicKey
      );
  });

  async function escrowBalance(): Promise<bigint> {
    const account = await testEnvironment.mintHelper.getAccount(escrowAccount);
    return account.amount;
  }

  async function actionSucceeded(
    action: () => Promise<unknown>
  ): Promise<boolean> {
    try {
      await action();
      return true;
    } catch (_error) {
      return false;
    }
  }

  it("keeps investor tokens in the first escrow when a second escrow becomes the stored address", async () => {
    const balanceBeforeAttack = await escrowBalance();
    assert.equal(balanceBeforeAttack, BigInt(lockedAmount));

    const timelockBefore = await getTimelockAccountData(
      tokenlockProgram,
      tokenlockDataPubkey,
      investorWallet.publicKey
    );
    assert.equal(
      timelockBefore.timelocks[0].totalAmount.toNumber(),
      lockedAmount
    );
    assert.equal(timelockBefore.timelocks[0].tokensTransferred.toNumber(), 0);
    assert.equal(timelockBefore.timelocks[0].cancelableByCount, 0);

    const protectedWhileCurrent = await actionSucceeded(() =>
      testEnvironment.accessControlHelper.forceTransferBetween(
        lockedAmount,
        escrowOwnerPubkey,
        escrowAccount,
        issuerAdmin.publicKey,
        reserveAdminTokenAccount,
        issuerAdmin,
        testEnvironment.connection
      )
    );
    assert.isFalse(
      protectedWhileCurrent,
      "Force transfer must fail while the escrow is the stored lockup address"
    );
    assert.equal(await escrowBalance(), BigInt(lockedAmount));

    const secondLockup = await openTokenlock();
    // A later fix can reject this call while the first escrow still holds tokens.
    // The seizure calls below must still fail in that case.
    try {
      await testEnvironment.accessControlHelper.setLockupEscrowAccount(
        secondLockup.escrowAccount,
        secondLockup.tokenlockDataPubkey,
        issuerAdmin
      );
    } catch (_error) {
      const { lockupEscrowAccount } =
        await testEnvironment.accessControlHelper.accessControlData();
      assert.equal(lockupEscrowAccount.toString(), escrowAccount.toString());
    }

    // Burn one token first. A later force transfer must not hide a burn
    // that failed only because the escrow was already empty.
    const burnedEscrow = await actionSucceeded(() =>
      testEnvironment.accessControlHelper.burnSecurities(
        new anchor.BN(1),
        escrowOwnerPubkey,
        escrowAccount,
        issuerAdmin
      )
    );
    const balanceAfterBurn = await escrowBalance();
    const movedFromEscrow = await actionSucceeded(() =>
      testEnvironment.accessControlHelper.forceTransferBetween(
        Number(balanceAfterBurn),
        escrowOwnerPubkey,
        escrowAccount,
        issuerAdmin.publicKey,
        reserveAdminTokenAccount,
        issuerAdmin,
        testEnvironment.connection
      )
    );
    const movedIntoEscrow = await actionSucceeded(() =>
      testEnvironment.accessControlHelper.forceTransferBetween(
        1,
        issuerAdmin.publicKey,
        reserveAdminTokenAccount,
        escrowOwnerPubkey,
        escrowAccount,
        issuerAdmin,
        testEnvironment.connection
      )
    );
    const frozeEscrow = await actionSucceeded(() =>
      testEnvironment.accessControlHelper.freezeWallet(
        escrowOwnerPubkey,
        escrowAccount,
        issuerAdmin
      )
    );

    const seized: string[] = [];
    if (movedFromEscrow) {
      seized.push("force transfer from the first escrow");
    }
    if (movedIntoEscrow) {
      seized.push("force transfer into the first escrow");
    }
    if (burnedEscrow) {
      seized.push("burn of the first escrow");
    }
    if (frozeEscrow) {
      seized.push("freeze of the first escrow");
    }
    assert.deepEqual(
      seized,
      [],
      `Issuer admin acted on the investor escrow after the stored address changed: ${seized.join(
        ", "
      )}`
    );

    const escrowAfter = await testEnvironment.mintHelper.getAccount(
      escrowAccount
    );
    assert.equal(escrowAfter.amount, BigInt(lockedAmount));
    assert.isFalse(escrowAfter.isFrozen);

    const timelockAfter = await getTimelockAccountData(
      tokenlockProgram,
      tokenlockDataPubkey,
      investorWallet.publicKey
    );
    assert.equal(
      timelockAfter.timelocks[0].totalAmount.toNumber(),
      lockedAmount
    );
    assert.equal(timelockAfter.timelocks[0].tokensTransferred.toNumber(), 0);

    const secondEscrow = await testEnvironment.mintHelper.getAccount(
      secondLockup.escrowAccount
    );
    assert.equal(secondEscrow.amount, BigInt(0));
  });
});
