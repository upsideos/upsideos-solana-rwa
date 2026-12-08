import * as anchor from "@coral-xyz/anchor";
import { assert } from "chai";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  createTransferCheckedWithTransferHookInstruction,
} from "@solana/spl-token";

import {
  TestEnvironment,
  TestEnvironmentParams,
} from "../helpers/test_environment";
import { getNowTs } from "../helpers/clock_helper";
import { solToLamports, topUpWallet } from "../utils";

// These tests fail until wallet revocation binds the closed security record
// to the holder and to the group named in the same instruction.
// A later change must make every test in this file pass.
// Do not change the assertions to match the current program.

const testEnvironmentParams: TestEnvironmentParams = {
  mint: {
    decimals: 6,
    name: "XYZ Token",
    symbol: "XYZ",
    uri: "https://example.com",
  },
  initialSupply: 1_000_000_000_000,
  maxHolders: 10,
  maxTotalSupply: 100_000_000_000_000,
};

const GROUP_ZERO = new anchor.BN(0);
const GROUP_ONE = new anchor.BN(1);

// Errors that mean the instruction was not the revocation under test.
const SETUP_ERROR_CODES = new Set([
  "AccountNotInitialized",
  "AccountOwnedByWrongProgram",
  "AccountDiscriminatorMismatch",
  "ConstraintAssociated",
  "ConstraintTokenMint",
  "ConstraintMint",
  "ConstraintTokenOwner",
  "Unauthorized",
  "NoWalletsInGroup",
]);

type WalletRegistration = {
  owner: Keypair;
  ata: PublicKey;
  saa: PublicKey;
};

function errorCode(err: unknown): string | undefined {
  const value = err as {
    error?: { errorCode?: { code?: string } };
    errorCode?: { code?: string };
  };
  return value?.error?.errorCode?.code ?? value?.errorCode?.code;
}

function roleOf(testEnvironment: TestEnvironment, wallet: Keypair): PublicKey {
  return testEnvironment.accessControlHelper.walletRolePDA(wallet.publicKey)[0];
}

async function boot(): Promise<TestEnvironment> {
  const testEnvironment = new TestEnvironment(testEnvironmentParams);
  await testEnvironment.setupAccessControl();
  await testEnvironment.setupTransferRestrictions();
  return testEnvironment;
}

async function createGroup(
  testEnvironment: TestEnvironment,
  groupId: anchor.BN
): Promise<PublicKey> {
  await testEnvironment.transferRestrictionsHelper.initializeTransferRestrictionGroup(
    groupId,
    roleOf(testEnvironment, testEnvironment.transferAdmin),
    testEnvironment.transferAdmin
  );
  return testEnvironment.transferRestrictionsHelper.groupPDA(groupId)[0];
}

async function createHolder(
  testEnvironment: TestEnvironment,
  holderId: anchor.BN
): Promise<PublicKey> {
  await testEnvironment.transferRestrictionsHelper.initializeTransferRestrictionHolder(
    holderId,
    roleOf(testEnvironment, testEnvironment.walletsAdmin),
    testEnvironment.walletsAdmin
  );
  return testEnvironment.transferRestrictionsHelper.holderPDA(holderId)[0];
}

async function createHolderGroup(
  testEnvironment: TestEnvironment,
  holder: PublicKey,
  groupId: anchor.BN,
  group: PublicKey
): Promise<PublicKey> {
  const holderGroup = testEnvironment.transferRestrictionsHelper.holderGroupPDA(
    holder,
    groupId
  )[0];
  await testEnvironment.transferRestrictionsHelper.initializeHolderGroup(
    holderGroup,
    holder,
    group,
    roleOf(testEnvironment, testEnvironment.walletsAdmin),
    testEnvironment.walletsAdmin
  );
  return holderGroup;
}

async function registerWallet(
  testEnvironment: TestEnvironment,
  groupId: anchor.BN,
  holderId: anchor.BN,
  holderGroup: PublicKey,
  owner: Keypair
): Promise<WalletRegistration> {
  const ata = await testEnvironment.mintHelper.createAssociatedTokenAccount(
    owner.publicKey,
    testEnvironment.walletsAdmin
  );
  await testEnvironment.transferRestrictionsHelper.initializeSecurityAssociatedAccount(
    groupId,
    holderId,
    holderGroup,
    owner.publicKey,
    ata,
    roleOf(testEnvironment, testEnvironment.walletsAdmin),
    testEnvironment.walletsAdmin
  );
  const saa =
    testEnvironment.transferRestrictionsHelper.securityAssociatedAccountPDA(
      ata
    )[0];
  return { owner, ata, saa };
}

async function accountExists(
  testEnvironment: TestEnvironment,
  pubkey: PublicKey
): Promise<boolean> {
  const info = await testEnvironment.connection.getAccountInfo(pubkey);
  return info !== null && info.data.length > 0;
}

async function revokeWallet(
  testEnvironment: TestEnvironment,
  wallet: WalletRegistration,
  group: PublicKey,
  holder: PublicKey,
  holderGroup: PublicKey
): Promise<void> {
  await testEnvironment.transferRestrictionsHelper.program.methods
    .revokeSecurityAssociatedAccount()
    .accountsStrict({
      securityAssociatedAccount: wallet.saa,
      group,
      holder,
      holderGroup,
      securityToken: testEnvironment.mintKeypair.publicKey,
      transferRestrictionData:
        testEnvironment.transferRestrictionsHelper
          .transferRestrictionDataPubkey,
      userWallet: wallet.owner.publicKey,
      associatedTokenAccount: wallet.ata,
      authorityWalletRole: roleOf(
        testEnvironment,
        testEnvironment.walletsAdmin
      ),
      payer: testEnvironment.walletsAdmin.publicKey,
      authority: testEnvironment.walletsAdmin.publicKey,
      systemProgram: SystemProgram.programId,
    })
    .signers([testEnvironment.walletsAdmin])
    .rpc({ commitment: testEnvironment.commitment });
}

// Returns the program error code when revocation is rejected.
// Returns null when the program accepts the revocation.
async function tryRevokeWallet(
  testEnvironment: TestEnvironment,
  wallet: WalletRegistration,
  group: PublicKey,
  holder: PublicKey,
  holderGroup: PublicKey
): Promise<string | null> {
  try {
    await revokeWallet(testEnvironment, wallet, group, holder, holderGroup);
    return null;
  } catch (err) {
    const code = errorCode(err);
    if (!code || SETUP_ERROR_CODES.has(code)) {
      throw err;
    }
    return code;
  }
}

async function openRule(
  testEnvironment: TestEnvironment,
  fromGroup: anchor.BN,
  toGroup: anchor.BN
): Promise<void> {
  const now = await getNowTs(testEnvironment.connection);
  const lockedUntil = new anchor.BN(Math.max(now, 1));
  await testEnvironment.transferRestrictionsHelper.initializeTransferRule(
    lockedUntil,
    fromGroup,
    toGroup,
    roleOf(testEnvironment, testEnvironment.transferAdmin),
    testEnvironment.transferAdmin
  );
}

async function transferTokens(
  testEnvironment: TestEnvironment,
  from: Keypair,
  fromAta: PublicKey,
  toAta: PublicKey,
  amount: bigint
): Promise<void> {
  await topUpWallet(
    testEnvironment.connection,
    from.publicKey,
    solToLamports(1)
  );
  const instruction = await createTransferCheckedWithTransferHookInstruction(
    testEnvironment.connection,
    fromAta,
    testEnvironment.mintKeypair.publicKey,
    toAta,
    from.publicKey,
    amount,
    testEnvironmentParams.mint.decimals,
    [],
    testEnvironment.commitment,
    TOKEN_2022_PROGRAM_ID
  );
  await sendAndConfirmTransaction(
    testEnvironment.connection,
    new Transaction().add(instruction),
    [from],
    { commitment: testEnvironment.commitment }
  );
}

describe("holder limits and unbound wallet revocation", () => {
  it("revokes one wallet and keeps the other wallet on that holder", async () => {
    const testEnvironment = await boot();
    const group = await createGroup(testEnvironment, GROUP_ONE);
    const holderId = new anchor.BN(0);
    const holder = await createHolder(testEnvironment, holderId);
    const holderGroup = await createHolderGroup(
      testEnvironment,
      holder,
      GROUP_ONE,
      group
    );
    const first = await registerWallet(
      testEnvironment,
      GROUP_ONE,
      holderId,
      holderGroup,
      Keypair.generate()
    );
    const second = await registerWallet(
      testEnvironment,
      GROUP_ONE,
      holderId,
      holderGroup,
      Keypair.generate()
    );

    await revokeWallet(testEnvironment, first, group, holder, holderGroup);

    const holderAfter =
      await testEnvironment.transferRestrictionsHelper.holderData(holder);
    const holderGroupAfter =
      await testEnvironment.transferRestrictionsHelper.holderGroupData(
        holderGroup
      );
    const groupAfter =
      await testEnvironment.transferRestrictionsHelper.groupData(group);
    assert.equal(holderAfter.currentWalletsCount.toNumber(), 1);
    assert.equal(holderGroupAfter.currentWalletsCount.toNumber(), 1);
    assert.equal(groupAfter.currentHoldersCount.toNumber(), 1);
    assert.isFalse(await accountExists(testEnvironment, first.saa));
    assert.isTrue(await accountExists(testEnvironment, second.saa));

    await revokeWallet(testEnvironment, second, group, holder, holderGroup);
    const groupAfterLast =
      await testEnvironment.transferRestrictionsHelper.groupData(group);
    assert.equal(groupAfterLast.currentHoldersCount.toNumber(), 0);
    const holdersBefore = (
      await testEnvironment.transferRestrictionsHelper.transferRestrictionData()
    ).currentHoldersCount.toNumber();
    await testEnvironment.transferRestrictionsHelper.revokeHolderGroup(
      holder,
      GROUP_ONE,
      roleOf(testEnvironment, testEnvironment.walletsAdmin),
      testEnvironment.walletsAdmin
    );
    await testEnvironment.transferRestrictionsHelper.revokeHolder(
      holder,
      roleOf(testEnvironment, testEnvironment.walletsAdmin),
      testEnvironment.walletsAdmin
    );
    const holdersAfter = (
      await testEnvironment.transferRestrictionsHelper.transferRestrictionData()
    ).currentHoldersCount.toNumber();
    assert.equal(holdersAfter, holdersBefore - 1);
    assert.isFalse(await accountExists(testEnvironment, holder));
  });

  it("rejects a spare wallet revocation that names a one-wallet holder in a full group", async () => {
    const testEnvironment = await boot();
    await testEnvironment.mintToReserveAdmin();
    const reserveAta = testEnvironment.mintHelper.getAssocciatedTokenAddress(
      testEnvironment.reserveAdmin.publicKey
    );
    const group0 =
      testEnvironment.transferRestrictionsHelper.groupPDA(GROUP_ZERO)[0];
    const holder0 = testEnvironment.transferRestrictionsHelper.holderPDA(
      new anchor.BN(0)
    )[0];
    const holderGroup0 =
      testEnvironment.transferRestrictionsHelper.holderGroupPDA(
        holder0,
        GROUP_ZERO
      )[0];
    const group1 = await createGroup(testEnvironment, GROUP_ONE);

    // The spare wallet joins an existing group 0 holder.
    // Group 0 has a maximum of 0, so the group limit is off.
    // This wallet does not increase the global holder count.
    const spare = await registerWallet(
      testEnvironment,
      GROUP_ZERO,
      new anchor.BN(0),
      holderGroup0,
      Keypair.generate()
    );
    const control = await registerWallet(
      testEnvironment,
      GROUP_ZERO,
      new anchor.BN(0),
      holderGroup0,
      Keypair.generate()
    );

    const victimId = new anchor.BN(1);
    const victimHolder = await createHolder(testEnvironment, victimId);
    const victimHolderGroup = await createHolderGroup(
      testEnvironment,
      victimHolder,
      GROUP_ONE,
      group1
    );
    const victim = await registerWallet(
      testEnvironment,
      GROUP_ONE,
      victimId,
      victimHolderGroup,
      Keypair.generate()
    );

    await testEnvironment.transferRestrictionsHelper.setHolderMax(
      new anchor.BN(2),
      roleOf(testEnvironment, testEnvironment.transferAdmin),
      testEnvironment.transferAdmin
    );
    await testEnvironment.transferRestrictionsHelper.setHolderGroupMax(
      new anchor.BN(1),
      GROUP_ONE,
      roleOf(testEnvironment, testEnvironment.transferAdmin),
      testEnvironment.transferAdmin
    );

    try {
      await createHolder(testEnvironment, new anchor.BN(2));
      assert.fail("global holder maximum must block a new holder");
    } catch (err) {
      assert.equal(errorCode(err), "MaxHoldersReached");
    }

    const spareData =
      await testEnvironment.transferRestrictionsHelper.securityAssociatedAccountData(
        spare.saa
      );
    assert.equal(spareData.group.toNumber(), 0);
    assert.equal(spareData.holder.toBase58(), holder0.toBase58());
    assert.notEqual(holder0.toBase58(), victimHolder.toBase58());

    // A bound revocation still succeeds. The next call uses the same instruction
    // with the holder and the group of a different wallet.
    await revokeWallet(testEnvironment, control, group0, holder0, holderGroup0);
    assert.isFalse(await accountExists(testEnvironment, control.saa));

    await openRule(testEnvironment, GROUP_ONE, GROUP_ONE);
    await openRule(testEnvironment, GROUP_ONE, GROUP_ZERO);
    await testEnvironment.accessControlHelper.forceTransferBetween(
      1_000_000,
      testEnvironment.reserveAdmin.publicKey,
      reserveAta,
      victim.owner.publicKey,
      victim.ata,
      testEnvironment.reserveAdmin,
      testEnvironment.connection
    );

    const rejection = await tryRevokeWallet(
      testEnvironment,
      spare,
      group1,
      victimHolder,
      victimHolderGroup
    );

    if (rejection !== null) {
      const victimHolderData =
        await testEnvironment.transferRestrictionsHelper.holderData(
          victimHolder
        );
      const victimHolderGroupData =
        await testEnvironment.transferRestrictionsHelper.holderGroupData(
          victimHolderGroup
        );
      const groupData =
        await testEnvironment.transferRestrictionsHelper.groupData(group1);
      const globalData =
        await testEnvironment.transferRestrictionsHelper.transferRestrictionData();
      assert.equal(victimHolderData.currentWalletsCount.toNumber(), 1);
      assert.equal(victimHolderGroupData.currentWalletsCount.toNumber(), 1);
      assert.equal(groupData.currentHoldersCount.toNumber(), 1);
      assert.equal(globalData.currentHoldersCount.toNumber(), 2);
      assert.isTrue(await accountExists(testEnvironment, spare.saa));
      assert.isTrue(await accountExists(testEnvironment, victim.saa));

      try {
        await testEnvironment.transferRestrictionsHelper.revokeHolder(
          victimHolder,
          roleOf(testEnvironment, testEnvironment.walletsAdmin),
          testEnvironment.walletsAdmin
        );
        assert.fail(
          "holder revocation must stop while the wallet count is not zero"
        );
      } catch (err) {
        assert.equal(errorCode(err), "CurrentWalletsCountMustBeZero");
      }

      try {
        await createHolder(testEnvironment, new anchor.BN(2));
        assert.fail("global holder maximum must still block a new holder");
      } catch (err) {
        assert.equal(errorCode(err), "MaxHoldersReached");
      }

      const outsider = Keypair.generate();
      const outsiderHolderGroup = await createHolderGroup(
        testEnvironment,
        holder0,
        GROUP_ONE,
        group1
      );
      const outsiderAta =
        await testEnvironment.mintHelper.createAssociatedTokenAccount(
          outsider.publicKey,
          testEnvironment.walletsAdmin
        );
      try {
        await testEnvironment.transferRestrictionsHelper.initializeSecurityAssociatedAccount(
          GROUP_ONE,
          new anchor.BN(0),
          outsiderHolderGroup,
          outsider.publicKey,
          outsiderAta,
          roleOf(testEnvironment, testEnvironment.walletsAdmin),
          testEnvironment.walletsAdmin
        );
        assert.fail("group holder maximum must still block a new holder");
      } catch (err) {
        assert.equal(errorCode(err), "MaxHoldersReachedInsideTheGroup");
      }
      const groupAfter =
        await testEnvironment.transferRestrictionsHelper.groupData(group1);
      assert.equal(groupAfter.currentHoldersCount.toNumber(), 1);
      return;
    }

    await testEnvironment.transferRestrictionsHelper.revokeHolderGroup(
      victimHolder,
      GROUP_ONE,
      roleOf(testEnvironment, testEnvironment.walletsAdmin),
      testEnvironment.walletsAdmin
    );
    await testEnvironment.transferRestrictionsHelper.revokeHolder(
      victimHolder,
      roleOf(testEnvironment, testEnvironment.walletsAdmin),
      testEnvironment.walletsAdmin
    );

    const extraId = new anchor.BN(2);
    const extraHolder = await createHolder(testEnvironment, extraId);
    const extraHolderGroup = await createHolderGroup(
      testEnvironment,
      extraHolder,
      GROUP_ONE,
      group1
    );
    const extra = await registerWallet(
      testEnvironment,
      GROUP_ONE,
      extraId,
      extraHolderGroup,
      Keypair.generate()
    );

    await transferTokens(
      testEnvironment,
      victim.owner,
      victim.ata,
      extra.ata,
      BigInt(400_000)
    );
    await transferTokens(
      testEnvironment,
      extra.owner,
      extra.ata,
      reserveAta,
      BigInt(100_000)
    );

    const extraBalance = (
      await testEnvironment.mintHelper.getAccount(extra.ata)
    ).amount;
    const victimBalance = (
      await testEnvironment.mintHelper.getAccount(victim.ata)
    ).amount;
    const globalData =
      await testEnvironment.transferRestrictionsHelper.transferRestrictionData();
    const groupData =
      await testEnvironment.transferRestrictionsHelper.groupData(group1);
    const victimRecordOpen = await accountExists(testEnvironment, victim.saa);
    const spareRecordOpen = await accountExists(testEnvironment, spare.saa);
    const victimHolderOpen = await accountExists(testEnvironment, victimHolder);

    assert.fail(
      "Spare wallet revocation named another holder. " +
        `Program error was not returned. ` +
        `Global holders ${globalData.currentHoldersCount.toString()} of max ${globalData.maxHolders.toString()}. ` +
        `Group holders ${groupData.currentHoldersCount.toString()} of max ${groupData.maxHolders.toString()}. ` +
        `Victim security record open ${victimRecordOpen}. Victim holder open ${victimHolderOpen}. ` +
        `Spare security record open ${spareRecordOpen}. ` +
        `Victim balance ${victimBalance.toString()}. Extra balance ${extraBalance.toString()}.`
    );
  });

  it("rejects revocation of a group 0 wallet that names the same holder group 1", async () => {
    const testEnvironment = await boot();
    const group0 =
      testEnvironment.transferRestrictionsHelper.groupPDA(GROUP_ZERO)[0];
    const group1 = await createGroup(testEnvironment, GROUP_ONE);
    const holderId = new anchor.BN(0);
    const holder = await createHolder(testEnvironment, holderId);
    const holderGroup0 = await createHolderGroup(
      testEnvironment,
      holder,
      GROUP_ZERO,
      group0
    );
    const holderGroup1 = await createHolderGroup(
      testEnvironment,
      holder,
      GROUP_ONE,
      group1
    );
    const groupZeroWallet = await registerWallet(
      testEnvironment,
      GROUP_ZERO,
      holderId,
      holderGroup0,
      Keypair.generate()
    );
    const groupOneWallet = await registerWallet(
      testEnvironment,
      GROUP_ONE,
      holderId,
      holderGroup1,
      Keypair.generate()
    );
    await testEnvironment.transferRestrictionsHelper.setHolderGroupMax(
      new anchor.BN(1),
      GROUP_ONE,
      roleOf(testEnvironment, testEnvironment.transferAdmin),
      testEnvironment.transferAdmin
    );

    const rejection = await tryRevokeWallet(
      testEnvironment,
      groupZeroWallet,
      group1,
      holder,
      holderGroup1
    );

    if (rejection !== null) {
      const holderData =
        await testEnvironment.transferRestrictionsHelper.holderData(holder);
      const holderGroupData =
        await testEnvironment.transferRestrictionsHelper.holderGroupData(
          holderGroup1
        );
      const groupData =
        await testEnvironment.transferRestrictionsHelper.groupData(group1);
      assert.equal(holderData.currentWalletsCount.toNumber(), 2);
      assert.equal(holderGroupData.currentWalletsCount.toNumber(), 1);
      assert.equal(groupData.currentHoldersCount.toNumber(), 1);
      assert.isTrue(await accountExists(testEnvironment, groupZeroWallet.saa));
      assert.isTrue(await accountExists(testEnvironment, groupOneWallet.saa));
      return;
    }

    const extraHolder = await createHolder(testEnvironment, new anchor.BN(1));
    const extraHolderGroup = await createHolderGroup(
      testEnvironment,
      extraHolder,
      GROUP_ONE,
      group1
    );
    const extra = await registerWallet(
      testEnvironment,
      GROUP_ONE,
      new anchor.BN(1),
      extraHolderGroup,
      Keypair.generate()
    );
    const groupData =
      await testEnvironment.transferRestrictionsHelper.groupData(group1);
    assert.fail(
      "Revocation of the group 0 wallet decreased the group 1 holder count. " +
        `Group holders ${groupData.currentHoldersCount.toString()} of max ${groupData.maxHolders.toString()}. ` +
        `Group 1 wallet still open ${await accountExists(
          testEnvironment,
          groupOneWallet.saa
        )}. ` +
        `Extra wallet ${extra.owner.publicKey.toBase58()} is registered in the full group.`
    );
  });

  it("rejects revocation that names another holder in the same full group", async () => {
    const testEnvironment = await boot();
    const group1 = await createGroup(testEnvironment, GROUP_ONE);
    const holder0 = await createHolder(testEnvironment, new anchor.BN(0));
    const holderGroup0 = await createHolderGroup(
      testEnvironment,
      holder0,
      GROUP_ONE,
      group1
    );
    const kept = await registerWallet(
      testEnvironment,
      GROUP_ONE,
      new anchor.BN(0),
      holderGroup0,
      Keypair.generate()
    );
    const spare = await registerWallet(
      testEnvironment,
      GROUP_ONE,
      new anchor.BN(0),
      holderGroup0,
      Keypair.generate()
    );
    const holder1 = await createHolder(testEnvironment, new anchor.BN(1));
    const holderGroup1 = await createHolderGroup(
      testEnvironment,
      holder1,
      GROUP_ONE,
      group1
    );
    const other = await registerWallet(
      testEnvironment,
      GROUP_ONE,
      new anchor.BN(1),
      holderGroup1,
      Keypair.generate()
    );

    await testEnvironment.transferRestrictionsHelper.setHolderMax(
      new anchor.BN(2),
      roleOf(testEnvironment, testEnvironment.transferAdmin),
      testEnvironment.transferAdmin
    );
    await testEnvironment.transferRestrictionsHelper.setHolderGroupMax(
      new anchor.BN(2),
      GROUP_ONE,
      roleOf(testEnvironment, testEnvironment.transferAdmin),
      testEnvironment.transferAdmin
    );

    const spareData =
      await testEnvironment.transferRestrictionsHelper.securityAssociatedAccountData(
        spare.saa
      );
    assert.equal(spareData.group.toNumber(), 1);
    assert.equal(spareData.holder.toBase58(), holder0.toBase58());

    const rejection = await tryRevokeWallet(
      testEnvironment,
      spare,
      group1,
      holder1,
      holderGroup1
    );

    if (rejection !== null) {
      const otherHolder =
        await testEnvironment.transferRestrictionsHelper.holderData(holder1);
      const otherGroup =
        await testEnvironment.transferRestrictionsHelper.holderGroupData(
          holderGroup1
        );
      const groupData =
        await testEnvironment.transferRestrictionsHelper.groupData(group1);
      const globalData =
        await testEnvironment.transferRestrictionsHelper.transferRestrictionData();
      assert.equal(otherHolder.currentWalletsCount.toNumber(), 1);
      assert.equal(otherGroup.currentWalletsCount.toNumber(), 1);
      assert.equal(groupData.currentHoldersCount.toNumber(), 2);
      assert.equal(globalData.currentHoldersCount.toNumber(), 2);
      assert.isTrue(await accountExists(testEnvironment, spare.saa));
      assert.isTrue(await accountExists(testEnvironment, other.saa));
      assert.isTrue(await accountExists(testEnvironment, kept.saa));
      return;
    }

    await testEnvironment.transferRestrictionsHelper.revokeHolderGroup(
      holder1,
      GROUP_ONE,
      roleOf(testEnvironment, testEnvironment.walletsAdmin),
      testEnvironment.walletsAdmin
    );
    await testEnvironment.transferRestrictionsHelper.revokeHolder(
      holder1,
      roleOf(testEnvironment, testEnvironment.walletsAdmin),
      testEnvironment.walletsAdmin
    );
    const extraHolder = await createHolder(testEnvironment, new anchor.BN(2));
    const extraHolderGroup = await createHolderGroup(
      testEnvironment,
      extraHolder,
      GROUP_ONE,
      group1
    );
    await registerWallet(
      testEnvironment,
      GROUP_ONE,
      new anchor.BN(2),
      extraHolderGroup,
      Keypair.generate()
    );

    const globalData =
      await testEnvironment.transferRestrictionsHelper.transferRestrictionData();
    const groupData =
      await testEnvironment.transferRestrictionsHelper.groupData(group1);
    assert.fail(
      "Revocation of one holder wallet decreased a different holder in the same group. " +
        `Global holders ${globalData.currentHoldersCount.toString()} of max ${globalData.maxHolders.toString()}. ` +
        `Group holders ${groupData.currentHoldersCount.toString()} of max ${groupData.maxHolders.toString()}. ` +
        `Kept wallet open ${await accountExists(testEnvironment, kept.saa)}. ` +
        `Other wallet open ${await accountExists(testEnvironment, other.saa)}.`
    );
  });
});
