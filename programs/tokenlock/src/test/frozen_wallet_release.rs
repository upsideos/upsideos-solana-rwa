//! Tests for escrow release when the investor token account is frozen.
//!
//! The tests require the program to reject the release. They fail until the program does that.

use super::{TestFixture, UUID};
use crate::tokenlock;
use crate::{
    CancelTimelock, CancelTimelockBumps, ManagementTokenlock, ManagementTokenlockBumps,
    TransferFrom, TransferFromBumps, TransferTimelock, TransferTimelockBumps,
};
use anchor_lang::prelude::*;
use anchor_lang::{AccountSerialize, Discriminator};
use solana_sdk::{
    account::Account as SolanaAccount, account_info::IntoAccountInfo, program_pack::Pack,
};
use spl_pod::{optional_keys::OptionalNonZeroPubkey, primitives::PodBool};
use spl_token_2022::{
    error::TokenError,
    extension::{
        permanent_delegate::PermanentDelegate, BaseStateWithExtensionsMut, ExtensionType,
        PodStateWithExtensionsMut,
    },
    instruction::transfer_checked,
    pod::{PodCOption, PodMint},
    processor::Processor,
    state::{Account as TokenAccount, AccountState, Mint},
};
use tokenlock_accounts::states::Timelock;
use transfer_restrictions::TransferRestrictionData;

const RELEASE_AMOUNT: u64 = 10_000;
const TOTAL_LOCKED: u64 = 1_000_000_000;

fn pack_investor_token_account(data: &mut Vec<u8>, owner: &Pubkey, state: AccountState) {
    TokenAccount::pack(
        TokenAccount {
            state,
            amount: 0,
            owner: *owner,
            ..Default::default()
        },
        data,
    )
    .expect("pack investor token account");
}

fn run_transfer(investor_state: AccountState) -> (Result<()>, u64) {
    let mut fixture_create_release = TestFixture::default();
    let program_id = fixture_create_release.program_id;
    let tokenlock_account_info = fixture_create_release.tokenlock_account.into_account_info();
    let mut authority_info = fixture_create_release.authority.into_account_info();
    let authority_wallet_role_info = fixture_create_release
        .authority_wallet_role
        .into_account_info();
    let access_control_info = fixture_create_release.access_control.into_account_info();
    let mut accounts_create_release = TestFixture::create_release_schedule(
        tokenlock_account_info,
        &mut authority_info,
        &authority_wallet_role_info,
        &access_control_info,
    )
    .expect("create release accounts");

    let bumps = ManagementTokenlockBumps::default();
    let ctx: Context<ManagementTokenlock> =
        Context::new(&program_id, &mut accounts_create_release, &[], bumps);
    tokenlock::create_release_schedule(ctx, UUID, 2, 0, 5000, 3600).expect("create schedule");

    let mut fixture = TestFixture::default();
    let investor_wallet = fixture.authority.0;
    pack_investor_token_account(
        &mut fixture.authority_account.1.data,
        &investor_wallet,
        investor_state,
    );

    let tokenlock_account_info = fixture.tokenlock_account.into_account_info();
    let escrow_account_info = fixture.escrow_account.into_account_info();
    let timelock_account_info = fixture.timelock_account.into_account_info();
    let mut authority_info = fixture.authority.into_account_info();
    let pda_info = fixture.pda_account.into_account_info();
    let to_info = fixture.to.into_account_info();
    let mint_info = fixture.mint_address.into_account_info();
    let token_program_info = fixture.token_program.into_account_info();
    let transfer_restrictions_program_info =
        fixture.transfer_restrictions_program.into_account_info();
    let authority_account_info = fixture.authority_account.into_account_info();
    let security_associated_account_from_info =
        fixture.security_associated_account_from.into_account_info();
    let security_associated_account_to_info =
        fixture.security_associated_account_to.into_account_info();
    let transfer_rule_info = fixture.transfer_rule.into_account_info();
    let mut accounts = TestFixture::transfer(
        &escrow_account_info,
        tokenlock_account_info,
        &timelock_account_info,
        pda_info,
        &mut authority_info,
        &to_info,
        &mint_info,
        &token_program_info,
        &transfer_restrictions_program_info,
        authority_account_info,
        &security_associated_account_from_info,
        &security_associated_account_to_info,
        &transfer_rule_info,
    )
    .expect("transfer accounts");
    accounts.tokenlock_account = accounts_create_release.tokenlock_account;
    accounts.timelock_account.target_account = accounts.authority.key();
    accounts.timelock_account.timelocks.push(Timelock {
        schedule_id: 0,
        commencement_timestamp: 1,
        tokens_transferred: 0,
        total_amount: TOTAL_LOCKED,
        cancelable_by_count: 0,
        cancelable_by: [0; 10],
        signer_hash: [0; 20],
    });

    let remaining_accounts: &[AccountInfo] = &[fixture_create_release
        .transfer_restrictions_data
        .into_account_info()];
    let bumps = TransferFromBumps::default();
    let ctx: Context<TransferFrom> =
        Context::new(&program_id, &mut accounts, remaining_accounts, bumps);
    let result = tokenlock::transfer(ctx, RELEASE_AMOUNT);
    let recorded = accounts.timelock_account.timelocks[0].tokens_transferred;
    (result, recorded)
}

fn run_transfer_timelock(investor_state: AccountState) -> (Result<()>, u64) {
    let mut fixture_create_release = TestFixture::default();
    let program_id = fixture_create_release.program_id;
    let tokenlock_account_info = fixture_create_release.tokenlock_account.into_account_info();
    let mut authority_info = fixture_create_release.authority.into_account_info();
    let authority_wallet_role_info = fixture_create_release
        .authority_wallet_role
        .into_account_info();
    let access_control_info = fixture_create_release.access_control.into_account_info();
    let mut accounts_create_release = TestFixture::create_release_schedule(
        tokenlock_account_info,
        &mut authority_info,
        &authority_wallet_role_info,
        &access_control_info,
    )
    .expect("create release accounts");

    let bumps = ManagementTokenlockBumps::default();
    let ctx: Context<ManagementTokenlock> =
        Context::new(&program_id, &mut accounts_create_release, &[], bumps);
    tokenlock::create_release_schedule(ctx, UUID, 2, 0, 5000, 3600).expect("create schedule");

    let mut fixture = TestFixture::default();
    let program_id = fixture.program_id;
    let investor_wallet = fixture.authority.0;
    pack_investor_token_account(
        &mut fixture.authority_account.1.data,
        &investor_wallet,
        investor_state,
    );

    let tokenlock_account_info = fixture.tokenlock_account.into_account_info();
    let escrow_account_info = fixture.escrow_account.into_account_info();
    let timelock_account_info = fixture.timelock_account.into_account_info();
    let mut authority_info = fixture.authority.into_account_info();
    let pda_info = fixture.pda_account.into_account_info();
    let to_info = fixture.to.into_account_info();
    let token_program_info = fixture.token_program.into_account_info();
    let mint_info = fixture.mint_address.into_account_info();
    let transfer_restrictions_program_info =
        fixture.transfer_restrictions_program.into_account_info();
    let authority_account_info = fixture.authority_account.into_account_info();
    let security_associated_account_from_info =
        fixture.security_associated_account_from.into_account_info();
    let security_associated_account_to_info =
        fixture.security_associated_account_to.into_account_info();
    let transfer_rule_info = fixture.transfer_rule.into_account_info();
    let mut accounts = TestFixture::transfer_timelock(
        &escrow_account_info,
        &tokenlock_account_info,
        &timelock_account_info,
        pda_info,
        &mut authority_info,
        &to_info,
        &mint_info,
        &token_program_info,
        &transfer_restrictions_program_info,
        authority_account_info,
        &security_associated_account_from_info,
        &security_associated_account_to_info,
        &transfer_rule_info,
    )
    .expect("transfer timelock accounts");
    accounts.tokenlock_account = accounts_create_release.tokenlock_account;
    accounts.timelock_account.target_account = accounts.authority.key();
    accounts.timelock_account.timelocks.push(Timelock {
        schedule_id: 0,
        commencement_timestamp: 1,
        tokens_transferred: 0,
        total_amount: TOTAL_LOCKED,
        cancelable_by_count: 0,
        cancelable_by: [0; 10],
        signer_hash: [0; 20],
    });

    let remaining_accounts: &[AccountInfo] = &[fixture_create_release
        .transfer_restrictions_data
        .into_account_info()];
    let bumps = TransferTimelockBumps::default();
    let ctx: Context<TransferTimelock> =
        Context::new(&program_id, &mut accounts, remaining_accounts, bumps);
    let result = tokenlock::transfer_timelock(ctx, RELEASE_AMOUNT, 0);
    let recorded = accounts.timelock_account.timelocks[0].tokens_transferred;
    (result, recorded)
}

fn token_account(
    key: Pubkey,
    mint: Pubkey,
    owner: Pubkey,
    amount: u64,
    state: AccountState,
) -> (Pubkey, SolanaAccount) {
    let mut account = SolanaAccount::new(1_000_000, TokenAccount::LEN, &spl_token_2022::id());
    TokenAccount::pack(
        TokenAccount {
            mint,
            owner,
            amount,
            state,
            ..Default::default()
        },
        &mut account.data,
    )
    .expect("pack token account");
    (key, account)
}

fn read_amount(account: &AccountInfo) -> u64 {
    let data = account.try_borrow_data().expect("borrow token data");
    TokenAccount::unpack(&data)
        .expect("unpack token account")
        .amount
}

/// Run the token-2022 transfer that the escrow release sends.
/// The frozen investor account is not the source and it is not the destination.
fn prove_token_program_debits_unfrozen_escrow() {
    let mint_key = Pubkey::new_unique();
    let escrow_key = Pubkey::new_unique();
    let recipient_key = Pubkey::new_unique();
    let investor_token_key = Pubkey::new_unique();
    let investor_wallet = Pubkey::new_unique();
    let recipient_wallet = Pubkey::new_unique();
    let pda_key = Pubkey::new_unique();
    let decimals = 6u8;
    let escrow_balance = 500_000u64;
    let frozen_balance = 40u64;
    let move_amount = 1_000u64;

    let mut mint_account = SolanaAccount::new(1_000_000, Mint::LEN, &spl_token_2022::id());
    Mint::pack(
        Mint {
            mint_authority: solana_sdk::program_option::COption::Some(Pubkey::new_unique()),
            supply: escrow_balance + frozen_balance,
            decimals,
            is_initialized: true,
            freeze_authority: solana_sdk::program_option::COption::Some(Pubkey::new_unique()),
        },
        &mut mint_account.data,
    )
    .expect("pack mint");

    let mut mint = (mint_key, mint_account);
    let mut escrow = token_account(
        escrow_key,
        mint_key,
        pda_key,
        escrow_balance,
        AccountState::Initialized,
    );
    let mut recipient = token_account(
        recipient_key,
        mint_key,
        recipient_wallet,
        0,
        AccountState::Initialized,
    );
    let mut investor = token_account(
        investor_token_key,
        mint_key,
        investor_wallet,
        frozen_balance,
        AccountState::Frozen,
    );
    let mut pda = (pda_key, SolanaAccount::default());
    let mut investor_signer = (investor_wallet, SolanaAccount::default());

    let mint_info = mint.into_account_info();
    let escrow_info = escrow.into_account_info();
    let recipient_info = recipient.into_account_info();
    let investor_info = investor.into_account_info();
    let mut pda_info = pda.into_account_info();
    pda_info.is_signer = true;
    let mut investor_signer_info = investor_signer.into_account_info();
    investor_signer_info.is_signer = true;

    let blocked = transfer_checked(
        &spl_token_2022::id(),
        investor_info.key,
        mint_info.key,
        recipient_info.key,
        investor_signer_info.key,
        &[],
        10,
        decimals,
    )
    .expect("frozen transfer instruction");
    let blocked_result = Processor::process(
        &spl_token_2022::id(),
        &[
            investor_info.clone(),
            mint_info.clone(),
            recipient_info.clone(),
            investor_signer_info.clone(),
        ],
        &blocked.data,
    );
    assert_eq!(
        blocked_result.expect_err("freeze must block a debit of the frozen account"),
        TokenError::AccountFrozen.into()
    );
    assert_eq!(read_amount(&investor_info), frozen_balance);
    assert_eq!(read_amount(&recipient_info), 0);
    assert_eq!(read_amount(&escrow_info), escrow_balance);

    let credit_frozen = transfer_checked(
        &spl_token_2022::id(),
        escrow_info.key,
        mint_info.key,
        investor_info.key,
        pda_info.key,
        &[],
        move_amount,
        decimals,
    )
    .expect("credit frozen instruction");
    let credit_result = Processor::process(
        &spl_token_2022::id(),
        &[
            escrow_info.clone(),
            mint_info.clone(),
            investor_info.clone(),
            pda_info.clone(),
        ],
        &credit_frozen.data,
    );
    assert_eq!(
        credit_result.expect_err("freeze must block a credit to the frozen account"),
        TokenError::AccountFrozen.into()
    );
    assert_eq!(read_amount(&investor_info), frozen_balance);
    assert_eq!(read_amount(&escrow_info), escrow_balance);

    let release = transfer_checked(
        &spl_token_2022::id(),
        escrow_info.key,
        mint_info.key,
        recipient_info.key,
        pda_info.key,
        &[],
        move_amount,
        decimals,
    )
    .expect("escrow transfer instruction");
    Processor::process(
        &spl_token_2022::id(),
        &[
            escrow_info.clone(),
            mint_info.clone(),
            recipient_info.clone(),
            pda_info.clone(),
        ],
        &release.data,
    )
    .expect("token program must debit the escrow when the investor account is frozen");
    assert_eq!(read_amount(&escrow_info), escrow_balance - move_amount);
    assert_eq!(read_amount(&recipient_info), move_amount);
    assert_eq!(read_amount(&investor_info), frozen_balance);
    assert_ne!(*investor_info.key, *escrow_info.key);
    assert_ne!(*investor_info.key, *recipient_info.key);
}

fn mint_with_permanent_delegate(delegate: Pubkey) -> Vec<u8> {
    let mint_len =
        ExtensionType::try_calculate_account_len::<Mint>(&[ExtensionType::PermanentDelegate])
            .expect("mint size");
    let mut data = vec![0u8; mint_len];
    let mut mint =
        PodStateWithExtensionsMut::<PodMint>::unpack_uninitialized(&mut data).expect("unpack mint");
    let extension = mint
        .init_extension::<PermanentDelegate>(true)
        .expect("init delegate");
    extension.delegate = OptionalNonZeroPubkey(delegate);
    mint.base.mint_authority = PodCOption::some(delegate);
    mint.base.decimals = 6;
    mint.base.supply = 1_000_000u64.into();
    mint.base.freeze_authority = PodCOption::some(delegate);
    mint.base.is_initialized = PodBool::from_bool(true);
    mint.init_account_type().expect("mint account type");
    data
}

/// The transfer hook returns success when the source is the lockup escrow.
fn prove_transfer_hook_accepts_escrow_source() {
    let token_program_id = spl_token_2022::id();
    let escrow_key = Pubkey::new_unique();
    let recipient_key = Pubkey::new_unique();
    let mint_key = Pubkey::new_unique();
    let permanent_delegate = Pubkey::new_unique();
    let pda_key = Pubkey::new_unique();
    let investor_wallet = Pubkey::new_unique();

    let mint_bytes = mint_with_permanent_delegate(permanent_delegate);
    let mut mint_account = SolanaAccount::new(1_000_000, mint_bytes.len(), &token_program_id);
    mint_account.data.clone_from(&mint_bytes);
    // Keep the buffer for the account. The local vec is only the source copy.
    drop(mint_bytes);

    let mut escrow = token_account(
        escrow_key,
        mint_key,
        pda_key,
        500_000,
        AccountState::Initialized,
    );
    let mut recipient = token_account(
        recipient_key,
        mint_key,
        Pubkey::new_unique(),
        0,
        AccountState::Initialized,
    );
    let mut investor = token_account(
        Pubkey::new_unique(),
        mint_key,
        investor_wallet,
        0,
        AccountState::Frozen,
    );
    let mut pda = (pda_key, SolanaAccount::default());
    let mut mint = (mint_key, mint_account);

    let (restriction_key, _bump) = Pubkey::find_program_address(
        &[
            transfer_restrictions::TRANSFER_RESTRICTION_DATA_PREFIX.as_bytes(),
            mint_key.as_ref(),
        ],
        &transfer_restrictions::ID,
    );
    let restriction = TransferRestrictionData {
        security_token_mint: mint_key,
        access_control_account: permanent_delegate,
        current_holders_count: 1,
        holder_ids: 1,
        max_holders: 100,
        // Transfers are paused. The hook still returns success because the source is the escrow.
        paused: true,
        lockup_escrow_account: Some(escrow_key),
    };
    let mut restriction_bytes = vec![0u8; 8 + TransferRestrictionData::INIT_SPACE];
    restriction
        .try_serialize(&mut restriction_bytes.as_mut_slice())
        .expect("serialize transfer restriction data");
    assert_eq!(
        &restriction_bytes[..8],
        TransferRestrictionData::DISCRIMINATOR
    );
    let mut restriction_account = SolanaAccount::new(
        1_000_000,
        restriction_bytes.len(),
        &transfer_restrictions::ID,
    );
    restriction_account.data.clone_from(&restriction_bytes);
    let mut restriction_pair = (restriction_key, restriction_account);

    let mut extra = (
        Pubkey::new_unique(),
        SolanaAccount::new(1_000_000, 8, &transfer_restrictions::ID),
    );
    let mut from_meta = (
        Pubkey::new_unique(),
        SolanaAccount::new(1_000_000, 8, &transfer_restrictions::ID),
    );
    let mut to_meta = (
        Pubkey::new_unique(),
        SolanaAccount::new(1_000_000, 8, &transfer_restrictions::ID),
    );
    let mut rule = (
        Pubkey::new_unique(),
        SolanaAccount::new(1_000_000, 8, &transfer_restrictions::ID),
    );

    let escrow_info = escrow.into_account_info();
    let recipient_info = recipient.into_account_info();
    let mint_info = mint.into_account_info();
    let pda_info = pda.into_account_info();
    let investor_info = investor.into_account_info();
    let restriction_info = restriction_pair.into_account_info();
    let extra_info = extra.into_account_info();
    let from_info = from_meta.into_account_info();
    let to_info = to_meta.into_account_info();
    let rule_info = rule.into_account_info();

    let investor_data = investor_info.try_borrow_data().unwrap();
    let investor_account = TokenAccount::unpack(&investor_data).unwrap();
    assert_eq!(investor_account.state, AccountState::Frozen);
    assert_ne!(*investor_info.key, *escrow_info.key);
    drop(investor_data);

    let mut hook_accounts = transfer_restrictions::ExecuteTransferHook {
        source_account: Box::new(InterfaceAccount::try_from(&escrow_info).expect("escrow token")),
        mint: Box::new(InterfaceAccount::try_from(&mint_info).expect("mint")),
        destination_account: Box::new(
            InterfaceAccount::try_from(&recipient_info).expect("recipient token"),
        ),
        owner_delegate: UncheckedAccount::try_from(&pda_info),
        extra_metas_account: UncheckedAccount::try_from(&extra_info),
        transfer_restriction_data: UncheckedAccount::try_from(&restriction_info),
        security_associated_account_from: UncheckedAccount::try_from(&from_info),
        security_associated_account_to: UncheckedAccount::try_from(&to_info),
        transfer_rule: UncheckedAccount::try_from(&rule_info),
    };
    let bumps = transfer_restrictions::ExecuteTransferHookBumps::default();
    let ctx = Context::new(&transfer_restrictions::ID, &mut hook_accounts, &[], bumps);
    transfer_restrictions::instructions::transfer_hook::handler(ctx, 1_000)
        .expect("hook must accept a debit from the lockup escrow");
}

#[test]
fn open_investor_transfer_records_the_release() {
    let (result, recorded) = run_transfer(AccountState::Initialized);
    assert!(
        result.is_ok(),
        "open investor account must be able to release vested tokens"
    );
    assert_eq!(recorded, RELEASE_AMOUNT);
}

#[test]
fn frozen_investor_transfer_must_not_release_escrow() {
    prove_token_program_debits_unfrozen_escrow();
    prove_transfer_hook_accepts_escrow_source();

    let (result, recorded) = run_transfer(AccountState::Frozen);
    assert_eq!(
        recorded, 0,
        "the program must not record the release when the investor token account is frozen"
    );
    assert!(
        result.is_err(),
        "the program must reject transfer when the investor token account is frozen"
    );
}

#[test]
fn frozen_investor_transfer_timelock_must_not_release_escrow() {
    let (result, recorded) = run_transfer_timelock(AccountState::Frozen);
    assert_eq!(
        recorded, 0,
        "the program must not record the schedule release when the investor token account is frozen"
    );
    assert!(
        result.is_err(),
        "the program must reject transfer_timelock when the investor token account is frozen"
    );
}

#[test]
fn issuer_cancel_succeeds_when_investor_token_account_is_frozen() {
    let mut fixture_create_release = TestFixture::default();
    let program_id = fixture_create_release.program_id;
    let tokenlock_account_info = fixture_create_release.tokenlock_account.into_account_info();
    let mut authority_info = fixture_create_release.authority.into_account_info();
    let authority_wallet_role_info = fixture_create_release
        .authority_wallet_role
        .into_account_info();
    let access_control_info = fixture_create_release.access_control.into_account_info();
    let mut accounts_create_release = TestFixture::create_release_schedule(
        tokenlock_account_info,
        &mut authority_info,
        &authority_wallet_role_info,
        &access_control_info,
    )
    .expect("create release accounts");

    let bumps = ManagementTokenlockBumps::default();
    let ctx: Context<ManagementTokenlock> =
        Context::new(&program_id, &mut accounts_create_release, &[], bumps);
    tokenlock::create_release_schedule(ctx, UUID, 2, 0, 5000, 3600).expect("create schedule");

    let mut fixture = TestFixture::default();
    let target_wallet = fixture.target.0;
    pack_investor_token_account(
        &mut fixture.target_assoc.1.data,
        &target_wallet,
        AccountState::Frozen,
    );

    let tokenlock_account_info = fixture.tokenlock_account.into_account_info();
    let escrow_account_info = fixture.escrow_account.into_account_info();
    let timelock_account_info = fixture.timelock_account.into_account_info();
    let mut authority_info = fixture.authority.into_account_info();
    let pda_info = fixture.pda_account.into_account_info();
    let target_info = fixture.target.into_account_info();
    let reclaimer_info = fixture.reclaimer.into_account_info();
    let target_assoc_info = fixture.target_assoc.into_account_info();
    let token_program_info = fixture.token_program.into_account_info();
    let mint_info = fixture.mint_address.into_account_info();
    let transfer_restrictions_program_info =
        fixture.transfer_restrictions_program.into_account_info();
    let security_associated_account_from_info =
        fixture.security_associated_account_from.into_account_info();
    let security_associated_account_to_info =
        fixture.security_associated_account_to.into_account_info();
    let transfer_rule_info = fixture.transfer_rule.into_account_info();
    let mut accounts = TestFixture::cancel_timelock(
        &escrow_account_info,
        &tokenlock_account_info,
        &timelock_account_info,
        target_info,
        pda_info,
        &mut authority_info,
        &reclaimer_info,
        &target_assoc_info,
        &mint_info,
        &token_program_info,
        &transfer_restrictions_program_info,
        &security_associated_account_from_info,
        &security_associated_account_to_info,
        &transfer_rule_info,
    )
    .expect("cancel accounts");

    let canceler = Pubkey::new_unique();
    accounts.tokenlock_account = accounts_create_release.tokenlock_account;
    accounts.timelock_account.target_account = accounts.target.key();
    accounts.timelock_account.cancelables.push(canceler);
    accounts.timelock_account.timelocks.push(Timelock {
        schedule_id: 0,
        commencement_timestamp: crate::utils::get_unix_timestamp(),
        tokens_transferred: 0,
        total_amount: TOTAL_LOCKED,
        cancelable_by_count: 1,
        cancelable_by: [0; 10],
        signer_hash: [0; 20],
    });

    let mut canceler_account = SolanaAccount::default();
    let mut canceler_info = (&canceler, &mut canceler_account).into_account_info();
    canceler_info.is_signer = true;
    accounts.authority = Signer::try_from(&canceler_info).expect("canceler signer");

    let remaining_accounts: &[AccountInfo] = &[fixture_create_release
        .transfer_restrictions_data
        .into_account_info()];
    let bumps = CancelTimelockBumps::default();
    let ctx: Context<CancelTimelock> =
        Context::new(&program_id, &mut accounts, remaining_accounts, bumps);
    tokenlock::cancel_timelock(ctx, 0)
        .expect("issuer cancel must succeed when the investor token account is frozen");
}
