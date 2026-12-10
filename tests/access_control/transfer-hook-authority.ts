import * as anchor from "@coral-xyz/anchor";
import { Program, workspace, BN } from "@coral-xyz/anchor";
import { assert } from "chai";
import {
  Keypair,
  PublicKey,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  createTransferCheckedInstruction,
  createTransferCheckedWithTransferHookInstruction,
  createUpdateTransferHookInstruction,
  getMint,
  getTransferHook,
} from "@solana/spl-token";

import { AccessControl } from "../../target/types/access_control";
import { TransferRestrictions } from "../../target/types/transfer_restrictions";
import { AccessControlHelper, Roles } from "../helpers/access-control_helper";
import { MintHelper } from "../helpers/mint_helper";
import { TransferRestrictionsHelper } from "../helpers/transfer-restrictions_helper";
import { solToLamports, topUpWallet } from "../utils";

// Token-2022 stores a zero program id as no transfer hook.
// See spl-pod 0.5.1 optional_keys.rs: None is the zero pubkey.
const NO_HOOK_PROGRAM = new PublicKey(new Uint8Array(32));

const DECIMALS = 6;
const MINT_AMOUNT = new BN(1_000_000 * 10 ** DECIMALS);
const TRANSFER_AMOUNT = BigInt(100_000 * 10 ** DECIMALS);

type HookFixture = {
  connection: anchor.web3.Connection;
  commitment: anchor.web3.Commitment;
  deployer: Keypair;
  hookAuthority: Keypair;
  ongoingAdmin: Keypair;
  holder: Keypair;
  mintKeypair: Keypair;
  accessControlHelper: AccessControlHelper;
  transferRestrictionsHelper: TransferRestrictionsHelper;
  mintHelper: MintHelper;
  holderTokenAccount: PublicKey;
  restrictionsProgramId: PublicKey;
};

function errorText(error: unknown): string {
  if (!error || typeof error !== "object") {
    return String(error);
  }
  const value = error as {
    message?: string;
    logs?: unknown;
    transactionLogs?: unknown;
  };
  const lines: string[] = [];
  if (typeof value.message === "string") {
    lines.push(value.message);
  }
  if (Array.isArray(value.logs)) {
    lines.push(...value.logs.map(String));
  }
  if (Array.isArray(value.transactionLogs)) {
    lines.push(...value.transactionLogs.map(String));
  }
  return lines.join("\n");
}

// Same sequence as deploy/run.ts and deploy/helpers.ts:
// the payer receives Contract Admin, the hook authority is an external key,
// another wallet receives the admin roles, then Contract Admin is revoked.
async function deploySecurityMint(
  authorityIsDeployer: boolean
): Promise<HookFixture> {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const connection = provider.connection;
  const commitment: anchor.web3.Commitment = "confirmed";
  const accessControlProgram =
    workspace.AccessControl as Program<AccessControl>;
  const transferRestrictionsProgram =
    workspace.TransferRestrictions as Program<TransferRestrictions>;

  const deployer = Keypair.generate();
  const separateHookAuthority = Keypair.generate();
  const hookAuthority = authorityIsDeployer ? deployer : separateHookAuthority;
  const ongoingAdmin = Keypair.generate();
  const holder = Keypair.generate();
  const mintKeypair = Keypair.generate();

  for (const wallet of [deployer, hookAuthority, ongoingAdmin, holder]) {
    await topUpWallet(connection, wallet.publicKey, solToLamports(10));
  }

  const accessControlHelper = new AccessControlHelper(
    accessControlProgram,
    mintKeypair.publicKey,
    commitment
  );
  const transferRestrictionsHelper = new TransferRestrictionsHelper(
    transferRestrictionsProgram,
    mintKeypair.publicKey,
    accessControlHelper.accessControlPubkey,
    commitment
  );
  const mintHelper = new MintHelper(
    connection,
    mintKeypair.publicKey,
    commitment
  );

  const initializeAccessControl =
    accessControlHelper.initializeAccessControlInstruction({
      decimals: DECIMALS,
      payer: deployer.publicKey,
      authority: hookAuthority.publicKey,
      name: "Sec XYZ Token",
      symbol: "SECXYZ",
      uri: "https://example.com",
      hookProgramId: transferRestrictionsProgram.programId,
      maxTotalSupply: new BN(100_000_000_000_000),
    });
  const [deployerWalletRole] = accessControlHelper.walletRolePDA(
    deployer.publicKey
  );
  const initializeExtraMetas =
    transferRestrictionsHelper.initializeExtraMetasAccount(
      deployer.publicKey,
      deployerWalletRole
    );

  await sendAndConfirmTransaction(
    connection,
    new Transaction().add(initializeAccessControl, initializeExtraMetas),
    [deployer, mintKeypair],
    { commitment }
  );

  await transferRestrictionsHelper.initializeTransferRestrictionData(
    new BN(100),
    deployerWalletRole,
    deployer
  );

  await accessControlHelper.grantRole(
    ongoingAdmin.publicKey,
    Roles.All,
    deployer
  );

  const holderTokenAccount = await mintHelper.createAssociatedTokenAccount(
    holder.publicKey,
    deployer
  );
  const [ongoingAdminWalletRole] = accessControlHelper.walletRolePDA(
    ongoingAdmin.publicKey
  );
  await transferRestrictionsHelper.initializeSecurityAssociatedAccountIfNotExists(
    holder.publicKey,
    holderTokenAccount,
    ongoingAdminWalletRole,
    ongoingAdmin,
    new BN(0)
  );
  const [holderSecurityAccount] =
    transferRestrictionsHelper.securityAssociatedAccountPDA(holderTokenAccount);
  await accessControlHelper.mintSecurities(
    MINT_AMOUNT,
    holder.publicKey,
    holderTokenAccount,
    ongoingAdmin,
    holderSecurityAccount
  );

  await accessControlHelper.revokeRole(
    deployer.publicKey,
    Roles.ContractAdmin,
    deployer
  );
  const deployerRole = await accessControlHelper.walletRoleData(
    deployerWalletRole
  );
  assert.equal(deployerRole.role, Roles.None);

  const mint = await getMint(
    connection,
    mintKeypair.publicKey,
    commitment,
    TOKEN_2022_PROGRAM_ID
  );
  assert.equal(
    mint.mintAuthority?.toBase58(),
    accessControlHelper.accessControlPubkey.toBase58()
  );
  assert.equal(
    mint.freezeAuthority?.toBase58(),
    accessControlHelper.accessControlPubkey.toBase58()
  );
  const hook = getTransferHook(mint);
  assert.isNotNull(hook);
  assert.equal(
    hook.programId.toBase58(),
    transferRestrictionsProgram.programId.toBase58()
  );

  return {
    connection,
    commitment,
    deployer,
    hookAuthority,
    ongoingAdmin,
    holder,
    mintKeypair,
    accessControlHelper,
    transferRestrictionsHelper,
    mintHelper,
    holderTokenAccount,
    restrictionsProgramId: transferRestrictionsProgram.programId,
  };
}

async function pauseTransfers(fixture: HookFixture, signer: Keypair) {
  const [authorityWalletRole] = fixture.accessControlHelper.walletRolePDA(
    signer.publicKey
  );
  await fixture.transferRestrictionsHelper.program.methods
    .pause(true)
    .accountsStrict({
      securityMint: fixture.mintKeypair.publicKey,
      transferRestrictionData:
        fixture.transferRestrictionsHelper.transferRestrictionDataPubkey,
      accessControlAccount: fixture.accessControlHelper.accessControlPubkey,
      authorityWalletRole,
      payer: signer.publicKey,
    })
    .signers([signer])
    .rpc({ commitment: fixture.commitment });
}

async function createTokenAccount(
  fixture: HookFixture,
  owner: PublicKey
): Promise<PublicKey> {
  return fixture.mintHelper.createAssociatedTokenAccount(
    owner,
    fixture.ongoingAdmin
  );
}

async function allowWallet(
  fixture: HookFixture,
  owner: PublicKey,
  tokenAccount: PublicKey
) {
  const [ongoingAdminWalletRole] = fixture.accessControlHelper.walletRolePDA(
    fixture.ongoingAdmin.publicKey
  );
  await fixture.transferRestrictionsHelper.initializeSecurityAssociatedAccountIfNotExists(
    owner,
    tokenAccount,
    ongoingAdminWalletRole,
    fixture.ongoingAdmin,
    new BN(0)
  );
}

async function transferBetween(
  fixture: HookFixture,
  destination: PublicKey,
  useHookAccounts: boolean
) {
  const instruction = useHookAccounts
    ? await createTransferCheckedWithTransferHookInstruction(
        fixture.connection,
        fixture.holderTokenAccount,
        fixture.mintKeypair.publicKey,
        destination,
        fixture.holder.publicKey,
        TRANSFER_AMOUNT,
        DECIMALS,
        [],
        fixture.commitment,
        TOKEN_2022_PROGRAM_ID
      )
    : createTransferCheckedInstruction(
        fixture.holderTokenAccount,
        fixture.mintKeypair.publicKey,
        destination,
        fixture.holder.publicKey,
        TRANSFER_AMOUNT,
        DECIMALS,
        [],
        TOKEN_2022_PROGRAM_ID
      );

  await sendAndConfirmTransaction(
    fixture.connection,
    new Transaction().add(instruction),
    [fixture.holder],
    { commitment: fixture.commitment }
  );
}

async function updateHookProgram(
  fixture: HookFixture,
  authority: Keypair,
  programId: PublicKey
) {
  const updateHook = createUpdateTransferHookInstruction(
    fixture.mintKeypair.publicKey,
    authority.publicKey,
    programId,
    [],
    TOKEN_2022_PROGRAM_ID
  );
  await sendAndConfirmTransaction(
    fixture.connection,
    new Transaction().add(updateHook),
    [authority],
    { commitment: fixture.commitment }
  );
}

async function currentHookProgram(fixture: HookFixture): Promise<PublicKey> {
  const mint = await getMint(
    fixture.connection,
    fixture.mintKeypair.publicKey,
    fixture.commitment,
    TOKEN_2022_PROGRAM_ID
  );
  const hook = getTransferHook(mint);
  assert.isNotNull(hook);
  return hook.programId;
}

// The hook authority must not change this mint after Contract Admin is gone.
// A later fix passes this test. The current program fails it.
async function expectHookUpdateRejected(
  fixture: HookFixture,
  nextProgramId: PublicKey
) {
  const restrictionsProgramId = fixture.restrictionsProgramId;
  let updateError: unknown = null;
  try {
    await updateHookProgram(fixture, fixture.hookAuthority, nextProgramId);
  } catch (error) {
    updateError = error;
  }

  const programIdAfter = await currentHookProgram(fixture);
  if (updateError === null || !programIdAfter.equals(restrictionsProgramId)) {
    const { paused } =
      await fixture.transferRestrictionsHelper.transferRestrictionData();
    assert.isTrue(paused);
    let moved = false;
    let transferProblem = "";
    try {
      const stranger = Keypair.generate();
      const destination = await createTokenAccount(fixture, stranger.publicKey);
      const [securityAccount] =
        fixture.transferRestrictionsHelper.securityAssociatedAccountPDA(
          destination
        );
      const securityAccountInfo = await fixture.connection.getAccountInfo(
        securityAccount
      );
      assert.isNull(securityAccountInfo);
      await transferBetween(fixture, destination, false);
      const destinationAccount = await fixture.mintHelper.getAccount(
        destination
      );
      const holderAccount = await fixture.mintHelper.getAccount(
        fixture.holderTokenAccount
      );
      moved =
        destinationAccount.amount === TRANSFER_AMOUNT &&
        holderAccount.amount ===
          BigInt(MINT_AMOUNT.toString()) - TRANSFER_AMOUNT;
    } catch (error) {
      transferProblem = errorText(error);
    }
    const { paused: pausedAfter } =
      await fixture.transferRestrictionsHelper.transferRestrictionData();
    assert.fail(
      "The hook authority changed this mint after Contract Admin revocation. " +
        "Hook program id is now " +
        programIdAfter.toBase58() +
        ". Pause flag is " +
        String(pausedAfter) +
        ". " +
        (moved
          ? "A holder moved tokens to a wallet with no security account."
          : "The follow-up transfer did not complete. " + transferProblem)
    );
  }

  assert.isNotNull(updateError);
  assert.equal(programIdAfter.toBase58(), restrictionsProgramId.toBase58());

  let transferError: unknown = null;
  try {
    const peer = Keypair.generate();
    const peerAccount = await createTokenAccount(fixture, peer.publicKey);
    await allowWallet(fixture, peer.publicKey, peerAccount);
    await transferBetween(fixture, peerAccount, true);
  } catch (error) {
    transferError = error;
  }
  const transferText = errorText(transferError);
  assert.include(transferText, "AllTransfersPaused");
}

describe("transfer hook authority after Contract Admin revocation", () => {
  it("blocks the deployer key from clearing the transfer hook", async () => {
    const fixture = await deploySecurityMint(true);
    assert.equal(
      fixture.hookAuthority.publicKey.toBase58(),
      fixture.deployer.publicKey.toBase58()
    );

    try {
      await pauseTransfers(fixture, fixture.deployer);
      assert.fail("The deployer still paused transfers after role revocation");
    } catch (error) {
      const anchorError = (
        error as { error?: { errorCode?: { code?: string } } }
      ).error;
      assert.equal(anchorError?.errorCode?.code, "Unauthorized");
    }

    await pauseTransfers(fixture, fixture.ongoingAdmin);
    const { paused } =
      await fixture.transferRestrictionsHelper.transferRestrictionData();
    assert.isTrue(paused);

    const peer = Keypair.generate();
    const peerAccount = await createTokenAccount(fixture, peer.publicKey);
    await allowWallet(fixture, peer.publicKey, peerAccount);
    let blocked: unknown = null;
    try {
      await transferBetween(fixture, peerAccount, true);
    } catch (error) {
      blocked = error;
    }
    assert.include(errorText(blocked), "AllTransfersPaused");

    await expectHookUpdateRejected(fixture, NO_HOOK_PROGRAM);
  });

  it("blocks the deployer key from replacing the transfer hook program", async () => {
    const fixture = await deploySecurityMint(true);
    await pauseTransfers(fixture, fixture.ongoingAdmin);
    const replacement = Keypair.generate().publicKey;
    assert.isFalse(replacement.equals(TOKEN_2022_PROGRAM_ID));
    assert.isFalse(replacement.equals(fixture.restrictionsProgramId));
    await expectHookUpdateRejected(fixture, replacement);
  });

  it("blocks a hook authority that never held Contract Admin", async () => {
    const fixture = await deploySecurityMint(false);
    assert.notEqual(
      fixture.hookAuthority.publicKey.toBase58(),
      fixture.deployer.publicKey.toBase58()
    );
    const [hookAuthorityRole] = fixture.accessControlHelper.walletRolePDA(
      fixture.hookAuthority.publicKey
    );
    const roleAccount = await fixture.connection.getAccountInfo(
      hookAuthorityRole
    );
    assert.isNull(roleAccount);

    await pauseTransfers(fixture, fixture.ongoingAdmin);
    await expectHookUpdateRejected(fixture, NO_HOOK_PROGRAM);
  });
});
