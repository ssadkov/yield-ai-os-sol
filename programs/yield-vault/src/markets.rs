//! v3 markets: an admin registry of lending markets, one `Position` per Safe and market, and a
//! per-Safe `SafeBook` with the owner's executor market set. Design: docs/yield-ai-v3-markets.md.
//!
//! The protocol program and the market address always come from the registry, never from the
//! caller. Amounts are measured from the Safe's own token balances before and after the CPI.
use super::*;
use anchor_spl::associated_token::get_associated_token_address_with_program_id;

pub const JUPITER_EARN_PROGRAM: Pubkey = pubkey!("jup3YeL8QhtSx1e253b2FDvsMNC87fDrgQZivbrndc9");
/// Jupiter Lend Earn discriminators. Both match live mainnet instructions
/// (deposit `4QgkAVL1…`, redeem `VyzuuCtow…` slot 480171668, 2026-12-11).
/// `JUP_REDEEM` is not the docs' `withdraw` discriminator
/// `[183, 18, 70, 156, 148, 109, 161, 34]`.
const JUP_DEPOSIT: [u8; 8] = [242, 35, 198, 137, 82, 225, 242, 182];
const JUP_REDEEM: [u8; 8] = [184, 12, 86, 149, 70, 196, 97, 225];
pub const MAX_EXECUTOR_MARKETS: usize = 8;
/// `Market::legacy_route` for a market with no pre-registry route.
pub const NO_LEGACY_ROUTE: u8 = u8::MAX;
/// Written into the Safe's fee-lock tail by `migrate_kamino_route`. The legacy Kamino
/// instructions refuse a Safe carrying it, so one position is never booked in two places.
pub const FEE_LOCK_MIGRATED_MAGIC: u32 = 0x5949_4D47;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum MarketKind {
    KaminoKVault,
    JupiterEarn,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum MarketStatus {
    Active,
    /// New deposits refused; exits keep working.
    WithdrawOnly,
}

/// One allowlisted market. Seeds: `["market", market]`.
#[account]
#[derive(InitSpace)]
pub struct Market {
    pub bump: u8,
    pub kind: MarketKind,
    pub status: MarketStatus,
    /// The executor may deposit here (exits are always allowed).
    pub executor_allowed: bool,
    /// Index into `Vault::route_principal` that this market replaces, or `NO_LEGACY_ROUTE`.
    pub legacy_route: u8,
    /// kVault state or Jupiter `lending` account.
    pub market: Pubkey,
    pub asset_mint: Pubkey,
    pub receipt_mint: Pubkey,
    pub receipt_token_program: Pubkey,
    /// Cap on the principal of all Safes in this market.
    pub tvl_cap: u64,
    /// Cap on one Safe's principal in this market. Applies to the owner too.
    pub safe_cap: u64,
    pub total_principal: u64,
}

/// Marks a mint as a market receipt. Seeds: `["receipt", receipt_mint]`.
#[account]
#[derive(InitSpace)]
pub struct ReceiptMint {
    pub bump: u8,
    pub market: Pubkey,
}

/// One Safe's position in one market. Seeds: `["position", safe, market]`.
#[account]
#[derive(InitSpace)]
pub struct Position {
    pub bump: u8,
    pub safe: Pubkey,
    pub market: Pubkey,
    /// Cost basis in asset base units; fees are charged only above it.
    pub principal: u64,
    pub locked_principal: u64,
    pub locked_bps: u16,
    pub open_bps: u16,
    pub opened_at: i64,
    pub updated_at: i64,
}

impl Position {
    pub fn fee_lock(&self) -> FeeLock {
        FeeLock { locked_principal: self.locked_principal, locked_bps: self.locked_bps, open_bps: self.open_bps }
    }
    pub fn set_fee_lock(&mut self, lock: FeeLock) {
        self.locked_principal = lock.locked_principal;
        self.locked_bps = lock.locked_bps;
        self.open_bps = lock.open_bps;
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub struct ExecutorMarket {
    pub market: Pubkey,
    /// Largest share of the Safe (all positions plus idle asset) the executor may put here.
    pub max_bps: u16,
}

/// Per-Safe totals and the owner's executor market set. Seeds: `["book", safe]`.
#[account]
#[derive(InitSpace)]
pub struct SafeBook {
    pub bump: u8,
    pub safe: Pubkey,
    pub total_principal: u64,
    pub open_positions: u16,
    #[max_len(8)]
    pub executor_markets: Vec<ExecutorMarket>,
}

#[event]
pub struct MarketDeposit {
    pub vault: Pubkey,
    pub market: Pubkey,
    pub deposited: u64,
    pub principal: u64,
}

#[event]
pub struct MarketExit {
    pub vault: Pubkey,
    pub market: Pubkey,
    pub received: u64,
    pub principal_out: u64,
    pub fee: u64,
}

/// Where the fields this program checks sit inside a protocol instruction's account list.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Layout {
    pub program: Pubkey,
    pub discriminator: [u8; 8],
    pub fixed: usize,
    pub signer: usize,
    pub market: usize,
    pub asset_ata: usize,
    pub receipt_ata: usize,
}

pub fn program_of(kind: MarketKind) -> Pubkey {
    match kind {
        MarketKind::KaminoKVault => KAMINO_KVAULT_PROGRAM,
        MarketKind::JupiterEarn => JUPITER_EARN_PROGRAM,
    }
}

pub fn deposit_layout(kind: MarketKind) -> Layout {
    match kind {
        MarketKind::KaminoKVault => Layout {
            program: KAMINO_KVAULT_PROGRAM, discriminator: KVAULT_DEPOSIT, fixed: KV_DEPOSIT_FIXED_ACCOUNTS,
            signer: KV_USER, market: KV_VAULT_STATE,
            asset_ata: KV_DEPOSIT_USER_TOKEN_ATA, receipt_ata: KV_DEPOSIT_USER_SHARES_ATA,
        },
        // signer, depositorTokenAccount, recipientTokenAccount, mint, lendingAdmin, lending, ... (17)
        MarketKind::JupiterEarn => Layout {
            program: JUPITER_EARN_PROGRAM, discriminator: JUP_DEPOSIT, fixed: 17,
            signer: 0, market: 5, asset_ata: 1, receipt_ata: 2,
        },
    }
}

/// `full` picks Kamino's reserve-pulling `withdraw`; Jupiter has one redeem path.
pub fn withdraw_layout(kind: MarketKind, full: bool) -> Layout {
    match kind {
        MarketKind::KaminoKVault => Layout {
            program: KAMINO_KVAULT_PROGRAM,
            discriminator: if full { KVAULT_WITHDRAW } else { KVAULT_WITHDRAW_FROM_AVAILABLE },
            fixed: if full { KV_WITHDRAW_FULL_FIXED_ACCOUNTS } else { KV_WITHDRAW_AVAILABLE_FIXED_ACCOUNTS },
            signer: KV_USER, market: KV_VAULT_STATE,
            asset_ata: KV_WITHDRAW_USER_TOKEN_ATA, receipt_ata: KV_WITHDRAW_USER_SHARES_ATA,
        },
        // signer, ownerTokenAccount (fToken), recipientTokenAccount (asset), lendingAdmin, lending, ... (18).
        // Live redeem does not match IDL 0.1.9 at index 11: that slot and index 13 are the
        // liquidity program `jupeiUmn…`, and index 12 is the liquidity account. The IDL puts
        // `claim_account` at 11. This program does not read index 11; a client must copy a
        // successful mainnet redeem, not the IDL.
        MarketKind::JupiterEarn => Layout {
            program: JUPITER_EARN_PROGRAM, discriminator: JUP_REDEEM, fixed: 18,
            signer: 0, market: 4, asset_ata: 2, receipt_ata: 1,
        },
    }
}

pub fn receipt_ata(safe: &Pubkey, market: &Market) -> Pubkey {
    get_associated_token_address_with_program_id(safe, &market.receipt_mint, &market.receipt_token_program)
}

/// Mint and balance of a token account that must belong to the Safe.
fn safe_token(info: &AccountInfo, safe: &Pubkey) -> Result<(Pubkey, u64)> {
    require!(
        *info.owner == anchor_spl::token::ID || *info.owner == anchor_spl::token_2022::ID,
        ErrorCode::NotSafeTokenAccount
    );
    let data = info.try_borrow_data()?;
    let account = InterfaceTokenAccount::try_deserialize(&mut &data[..])
        .map_err(|_| error!(ErrorCode::NotSafeTokenAccount))?;
    require_keys_eq!(account.owner, *safe, ErrorCode::NotSafeTokenAccount);
    Ok((account.mint, account.amount))
}

/// Checks the protocol accounts against the registry, then calls the protocol with the Safe PDA
/// as signer. `rem` = [protocol program, ...protocol accounts in IDL order, ...protocol tail].
fn invoke_market(vault: &Account<Vault>, market: &Market, rem: &[AccountInfo], layout: &Layout, amount: u64) -> Result<()> {
    require!(rem.len() > layout.fixed, ErrorCode::InvalidMarketAccounts);
    require_keys_eq!(rem[0].key(), layout.program, ErrorCode::InvalidMarketAccounts);
    let inner = &rem[1..];
    let safe = vault.key();
    require_keys_eq!(inner[layout.signer].key(), safe, ErrorCode::InvalidMarketAccounts);
    require_keys_eq!(inner[layout.market].key(), market.market, ErrorCode::MarketMismatch);
    require_keys_eq!(safe_token(&inner[layout.asset_ata], &safe)?.0, market.asset_mint, ErrorCode::MarketMismatch);
    require_keys_eq!(inner[layout.receipt_ata].key(), receipt_ata(&safe, market), ErrorCode::MarketMismatch);
    require_keys_eq!(safe_token(&inner[layout.receipt_ata], &safe)?.0, market.receipt_mint, ErrorCode::MarketMismatch);

    let metas: Vec<AccountMeta> = inner
        .iter()
        .map(|a| {
            let is_signer = a.key() == safe || a.is_signer;
            if a.is_writable { AccountMeta::new(a.key(), is_signer) } else { AccountMeta::new_readonly(a.key(), is_signer) }
        })
        .collect();
    let mut data = layout.discriminator.to_vec();
    data.extend_from_slice(&amount.to_le_bytes());
    let ix = Instruction { program_id: layout.program, accounts: metas, data };
    let seeds: &[&[u8]] = &[b"vault", vault.owner.as_ref(), &[vault.bump]];
    invoke_signed(&ix, rem, &[seeds])?;
    Ok(())
}

/// An executor appends its limits PDA last; the owner appends nothing.
fn split_policy<'a, 'info>(
    vault: &Account<'info, Vault>, is_owner: bool, rem: &'a [AccountInfo<'info>],
) -> Result<(&'a [AccountInfo<'info>], Option<(&'a AccountInfo<'info>, ExecutorLimits)>)> {
    if is_owner {
        return Ok((rem, None));
    }
    let (policy_info, protocol) = rem.split_last().ok_or(ErrorCode::ExecutorLimitsMissing)?;
    Ok((protocol, Some((policy_info, executor_policy_from_tail(vault, policy_info)?))))
}

pub fn is_migrated(data: &[u8]) -> bool {
    data.len() == VAULT_ACCOUNT_LEN
        && data[FEE_LOCK_OFFSET..FEE_LOCK_OFFSET + 4] == FEE_LOCK_MIGRATED_MAGIC.to_le_bytes()
}

/// A market that replaces a legacy route is usable only after that Safe migrated the route.
fn require_migrated_if_legacy(vault: &Account<Vault>, market: &Market) -> Result<()> {
    if market.legacy_route != NO_LEGACY_ROUTE {
        let info = vault.to_account_info();
        let data = info.try_borrow_data()?;
        require!(is_migrated(&data), ErrorCode::LegacyRouteNotMigrated);
    }
    Ok(())
}

/// Principal still booked on legacy routes (Kamino before migration, Exponent ONyc).
pub fn legacy_principal(vault: &Vault) -> u128 {
    vault.route_principal.iter().map(|p| u128::from(*p)).sum()
}

/// Executor share check: this position may hold at most `max_bps` of everything the Safe has.
pub fn within_share(principal_after: u64, all_principal_after: u128, idle_after: u64, max_bps: u16) -> bool {
    u128::from(principal_after) * u128::from(BPS_DENOMINATOR)
        <= (all_principal_after + u128::from(idle_after)) * u128::from(max_bps)
}

pub fn validate_executor_markets(markets: &[ExecutorMarket]) -> Result<()> {
    require!(markets.len() <= MAX_EXECUTOR_MARKETS, ErrorCode::TooManyExecutorMarkets);
    for (index, entry) in markets.iter().enumerate() {
        require!(entry.max_bps > 0 && u32::from(entry.max_bps) <= BPS_DENOMINATOR, ErrorCode::InvalidExecutorMarkets);
        require!(!markets[..index].iter().any(|m| m.market == entry.market), ErrorCode::InvalidExecutorMarkets);
    }
    Ok(())
}

fn init_book(book: &mut SafeBook, bump: u8, safe: Pubkey) {
    if book.safe == Pubkey::default() {
        book.bump = bump;
        book.safe = safe;
    }
}

fn init_position(position: &mut Position, bump: u8, safe: Pubkey, market: Pubkey, now: i64) {
    if position.safe == Pubkey::default() {
        position.bump = bump;
        position.safe = safe;
        position.market = market;
        position.opened_at = now;
    }
}

/// `withdraw` / `withdraw_spl` of a non-USDC mint: the last extra account must be the mint's
/// `["receipt", mint]` PDA, and it must be empty. Receipts leave only through `lend_withdraw`.
pub fn require_not_receipt(mint: &Pubkey, proof: Option<&AccountInfo>) -> Result<()> {
    let proof = proof.ok_or(ErrorCode::ReceiptProofMissing)?;
    let (expected, _) = Pubkey::find_program_address(&[b"receipt", mint.as_ref()], &crate::ID);
    require_keys_eq!(proof.key(), expected, ErrorCode::ReceiptProofMissing);
    require!(proof.data_is_empty(), ErrorCode::ReceiptUseLendWithdraw);
    Ok(())
}

// ---------- Handlers ----------

pub fn handle_register_market(
    ctx: Context<RegisterMarket>, kind: MarketKind, executor_allowed: bool,
    tvl_cap: u64, safe_cap: u64, legacy_route: u8,
) -> Result<()> {
    let market_key = ctx.accounts.market_state.key();
    let receipt_mint = ctx.accounts.receipt_mint.key();
    let asset_mint = ctx.accounts.asset_mint.key();
    require_keys_eq!(*ctx.accounts.market_state.owner, program_of(kind), ErrorCode::InvalidMarket);
    require_keys_neq!(asset_mint, receipt_mint, ErrorCode::InvalidMarket);
    require!(!exponent::protected_mint(&receipt_mint) && !exponent::protected_mint(&asset_mint), ErrorCode::InvalidMarket);
    // Only the pre-registry Kamino USDC route can be adopted, and only as itself.
    require!(
        legacy_route == NO_LEGACY_ROUTE
            || (legacy_route == ROUTE_KAMINO_USDC as u8 && kind == MarketKind::KaminoKVault
                && market_key == KAMINO_USDC_KVAULT && receipt_mint == KAMINO_USDC_KVAULT_SHARES),
        ErrorCode::InvalidMarket
    );
    let market = &mut ctx.accounts.market;
    market.bump = ctx.bumps.market;
    market.kind = kind;
    market.status = MarketStatus::Active;
    market.executor_allowed = executor_allowed;
    market.legacy_route = legacy_route;
    market.market = market_key;
    market.asset_mint = asset_mint;
    market.receipt_mint = receipt_mint;
    market.receipt_token_program = *ctx.accounts.receipt_mint.to_account_info().owner;
    market.tvl_cap = tvl_cap;
    market.safe_cap = safe_cap;
    market.total_principal = 0;
    let receipt = &mut ctx.accounts.receipt;
    receipt.bump = ctx.bumps.receipt;
    receipt.market = market_key;
    Ok(())
}

pub fn handle_set_market(
    ctx: Context<SetMarket>, status: MarketStatus, executor_allowed: bool, tvl_cap: u64, safe_cap: u64,
) -> Result<()> {
    let market = &mut ctx.accounts.market;
    market.status = status;
    market.executor_allowed = executor_allowed;
    market.tvl_cap = tvl_cap;
    market.safe_cap = safe_cap;
    Ok(())
}

pub fn handle_set_executor_markets(ctx: Context<SetExecutorMarkets>, markets: Vec<ExecutorMarket>) -> Result<()> {
    validate_executor_markets(&markets)?;
    let safe = ctx.accounts.vault.key();
    let book = &mut ctx.accounts.book;
    init_book(book, ctx.bumps.book, safe);
    book.executor_markets = markets;
    Ok(())
}

pub fn handle_migrate_kamino_route(ctx: Context<MigrateKaminoRoute>) -> Result<()> {
    let market = &ctx.accounts.market;
    require!(
        market.legacy_route == ROUTE_KAMINO_USDC as u8 && market.kind == MarketKind::KaminoKVault,
        ErrorCode::InvalidMarket
    );
    let safe = ctx.accounts.vault.key();
    let principal = ctx.accounts.vault.route_principal[ROUTE_KAMINO_USDC];
    let config_bps = ctx.accounts.config.performance_fee_bps;
    let lock = {
        let info = ctx.accounts.vault.to_account_info();
        let data = info.try_borrow_data()?;
        load_fee_lock(&data, &safe, principal, config_bps)?
    };
    {
        let info = ctx.accounts.vault.to_account_info();
        let mut data = info.try_borrow_mut_data()?;
        let raw = &mut data[FEE_LOCK_OFFSET..FEE_LOCK_OFFSET + 16];
        raw.fill(0);
        raw[0..4].copy_from_slice(&FEE_LOCK_MIGRATED_MAGIC.to_le_bytes());
    }
    let now = Clock::get()?.unix_timestamp;
    let market_key = ctx.accounts.market.market;
    let position = &mut ctx.accounts.position;
    init_position(position, ctx.bumps.position, safe, market_key, now);
    position.principal = principal;
    position.set_fee_lock(lock);
    position.updated_at = now;
    let book = &mut ctx.accounts.book;
    init_book(book, ctx.bumps.book, safe);
    book.total_principal = book.total_principal.checked_add(principal).ok_or(ErrorCode::ExecutorPositionLimit)?;
    if principal > 0 {
        book.open_positions = book.open_positions.saturating_add(1);
    }
    let market = &mut ctx.accounts.market;
    market.total_principal = market.total_principal.saturating_add(principal);
    ctx.accounts.vault.route_principal[ROUTE_KAMINO_USDC] = 0;
    Ok(())
}

pub fn handle_lend_deposit<'info>(ctx: Context<'_, '_, '_, 'info, LendDeposit<'info>>, amount: u64) -> Result<()> {
    require!(amount > 0, ErrorCode::ZeroAmount);
    let authority = ctx.accounts.authority.key();
    let is_owner = authority == ctx.accounts.vault.owner;
    require_owner_or_agent(&ctx.accounts.vault, &authority, &ctx.accounts.executor_registry)?;
    let market = Market::clone(&ctx.accounts.market);
    require!(market.status == MarketStatus::Active, ErrorCode::MarketWithdrawOnly);
    require!(is_owner || market.executor_allowed, ErrorCode::ExecutorMarketNotAllowed);
    require_migrated_if_legacy(&ctx.accounts.vault, &market)?;
    let (rem, mut policy) = split_policy(&ctx.accounts.vault, is_owner, ctx.remaining_accounts)?;

    let layout = deposit_layout(market.kind);
    require!(rem.len() > layout.fixed, ErrorCode::InvalidMarketAccounts);
    let safe = ctx.accounts.vault.key();
    let asset_info = &rem[1 + layout.asset_ata];
    let receipt_info = &rem[1 + layout.receipt_ata];
    let (_, idle_before) = safe_token(asset_info, &safe)?;
    let (_, receipts_before) = safe_token(receipt_info, &safe)?;
    invoke_market(&ctx.accounts.vault, &market, rem, &layout, amount)?;
    let (_, idle_after) = safe_token(asset_info, &safe)?;
    let (_, receipts_after) = safe_token(receipt_info, &safe)?;
    // Cost basis = what actually left the Safe, not the requested amount.
    let deposited = idle_before.saturating_sub(idle_after);
    require!(deposited > 0, ErrorCode::ZeroAmount);
    require!(receipts_after > receipts_before, ErrorCode::NoReceiptMinted);

    let now = Clock::get()?.unix_timestamp;
    let position = &mut ctx.accounts.position;
    init_position(position, ctx.bumps.position, safe, market.market, now);
    let principal_before = position.principal;
    let lock = note_deposit(position.fee_lock(), principal_before, ctx.accounts.config.performance_fee_bps)?;
    let principal_after = principal_before.checked_add(deposited).ok_or(ErrorCode::SafeCapExceeded)?;
    require!(principal_after <= market.safe_cap, ErrorCode::SafeCapExceeded);
    let market_total = market.total_principal.checked_add(deposited).ok_or(ErrorCode::MarketCapExceeded)?;
    require!(market_total <= market.tvl_cap, ErrorCode::MarketCapExceeded);

    let book = &mut ctx.accounts.book;
    init_book(book, ctx.bumps.book, safe);
    let book_total = book.total_principal.checked_add(deposited).ok_or(ErrorCode::ExecutorPositionLimit)?;
    let all_principal = legacy_principal(&ctx.accounts.vault) + u128::from(book_total);
    if !is_owner {
        let max_bps = book.executor_markets.iter()
            .find(|entry| entry.market == market.market)
            .map(|entry| entry.max_bps)
            .ok_or(ErrorCode::ExecutorMarketNotAllowed)?;
        require!(within_share(principal_after, all_principal, idle_after, max_bps), ErrorCode::AllocationExceeded);
    }
    charge_executor_volume(&ctx.accounts.vault, &authority, policy.as_mut().map(|(_, limits)| limits),
        deposited, Some(all_principal), now)?;
    if let Some((policy_info, limits)) = policy.as_ref() {
        save_executor_policy(policy_info, limits)?;
    }

    position.principal = principal_after;
    position.set_fee_lock(lock);
    position.updated_at = now;
    if principal_before == 0 {
        book.open_positions = book.open_positions.saturating_add(1);
    }
    book.total_principal = book_total;
    ctx.accounts.market.total_principal = market_total;
    ctx.accounts.vault.last_rebalance_ts = now;
    emit!(MarketDeposit { vault: safe, market: market.market, deposited, principal: principal_after });
    Ok(())
}

pub fn handle_lend_withdraw<'info>(
    ctx: Context<'_, '_, '_, 'info, LendWithdraw<'info>>, receipt_amount: u64, full: bool, min_out: u64,
) -> Result<()> {
    require!(receipt_amount > 0, ErrorCode::ZeroAmount);
    let authority = ctx.accounts.authority.key();
    let is_owner = authority == ctx.accounts.vault.owner;
    require_owner_or_agent(&ctx.accounts.vault, &authority, &ctx.accounts.executor_registry)?;
    require!(is_owner || min_out > 0, ErrorCode::MinUsdcOutNotMet);
    let market = Market::clone(&ctx.accounts.market);
    require!(receipt_amount != u64::MAX || market.kind == MarketKind::KaminoKVault, ErrorCode::InsufficientShares);
    require_migrated_if_legacy(&ctx.accounts.vault, &market)?;
    let (rem, mut policy) = split_policy(&ctx.accounts.vault, is_owner, ctx.remaining_accounts)?;

    let layout = withdraw_layout(market.kind, full);
    require!(rem.len() > layout.fixed, ErrorCode::InvalidMarketAccounts);
    let safe = ctx.accounts.vault.key();
    let asset_info = &rem[1 + layout.asset_ata];
    let receipt_info = &rem[1 + layout.receipt_ata];
    let (_, asset_before) = safe_token(asset_info, &safe)?;
    let (_, receipts_before) = safe_token(receipt_info, &safe)?;
    require!(receipt_amount == u64::MAX || receipt_amount <= receipts_before, ErrorCode::InsufficientShares);
    invoke_market(&ctx.accounts.vault, &market, rem, &layout, receipt_amount)?;
    let (_, asset_after) = safe_token(asset_info, &safe)?;
    let (_, receipts_after) = safe_token(receipt_info, &safe)?;
    let burned = receipts_before.checked_sub(receipts_after).ok_or(ErrorCode::InsufficientShares)?;
    require!(burned > 0 && (receipt_amount == u64::MAX || burned == receipt_amount), ErrorCode::InsufficientShares);
    let received = asset_after.saturating_sub(asset_before);
    require!(received >= min_out, ErrorCode::MinUsdcOutNotMet);

    let position = &mut ctx.accounts.position;
    let principal_before = position.principal;
    let (principal_out, fee, lock) = exit_fee(principal_before, burned, receipts_before, received, position.fee_lock())?;
    let now = Clock::get()?.unix_timestamp;
    charge_executor_volume(&ctx.accounts.vault, &authority, policy.as_mut().map(|(_, limits)| limits),
        received, None, now)?;
    if let Some((policy_info, limits)) = policy.as_ref() {
        save_executor_policy(policy_info, limits)?;
    }

    if fee > 0 {
        let treasury = &ctx.accounts.treasury_asset_ata;
        require_keys_eq!(treasury.owner, ctx.accounts.config.treasury, ErrorCode::InvalidTreasury);
        require_keys_eq!(treasury.mint, market.asset_mint, ErrorCode::InvalidTreasury);
        require_keys_eq!(*asset_info.owner, anchor_spl::token::ID, ErrorCode::NotSafeTokenAccount);
        let owner_key = ctx.accounts.vault.owner;
        let seeds: &[&[u8]] = &[b"vault", owner_key.as_ref(), &[ctx.accounts.vault.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer { from: asset_info.clone(), to: treasury.to_account_info(), authority: ctx.accounts.vault.to_account_info() },
                &[seeds],
            ),
            fee,
        )?;
    }

    let principal_after = principal_before.checked_sub(principal_out).ok_or(ErrorCode::PrincipalUnderflow)?;
    position.principal = principal_after;
    position.set_fee_lock(lock);
    position.updated_at = now;
    let book = &mut ctx.accounts.book;
    book.total_principal = book.total_principal.checked_sub(principal_out).ok_or(ErrorCode::PrincipalUnderflow)?;
    if principal_before > 0 && principal_after == 0 {
        book.open_positions = book.open_positions.saturating_sub(1);
    }
    let market_account = &mut ctx.accounts.market;
    market_account.total_principal = market_account.total_principal.saturating_sub(principal_out);
    ctx.accounts.vault.last_rebalance_ts = now;
    emit!(MarketExit { vault: safe, market: market.market, received, principal_out, fee });
    Ok(())
}

// ---------- Accounts ----------

#[derive(Accounts)]
pub struct RegisterMarket<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin)]
    pub config: Box<Account<'info, Config>>,
    /// CHECK: the external market (kVault state or Jupiter `lending`). Its owner must be the
    /// protocol program of `kind`; only its address is stored.
    pub market_state: UncheckedAccount<'info>,
    /// Classic SPL Token mint (USDC); fees are paid with the classic Token program.
    pub asset_mint: Box<Account<'info, Mint>>,
    pub receipt_mint: Box<InterfaceAccount<'info, InterfaceMint>>,
    #[account(init, payer = admin, space = 8 + Market::INIT_SPACE,
        seeds = [b"market", market_state.key().as_ref()], bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(init, payer = admin, space = 8 + ReceiptMint::INIT_SPACE,
        seeds = [b"receipt", receipt_mint.key().as_ref()], bump)]
    pub receipt: Box<Account<'info, ReceiptMint>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetMarket<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [b"market", market.market.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
}

#[derive(Accounts)]
pub struct SetExecutorMarkets<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [b"vault", owner.key().as_ref()], bump = vault.bump, has_one = owner)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(init_if_needed, payer = owner, space = 8 + SafeBook::INIT_SPACE,
        seeds = [b"book", vault.key().as_ref()], bump)]
    pub book: Box<Account<'info, SafeBook>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct MigrateKaminoRoute<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, seeds = [b"vault", owner.key().as_ref()], bump = vault.bump, has_one = owner)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [b"market", market.market.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(init, payer = owner, space = 8 + Position::INIT_SPACE,
        seeds = [b"position", vault.key().as_ref(), market.market.as_ref()], bump)]
    pub position: Box<Account<'info, Position>>,
    #[account(init_if_needed, payer = owner, space = 8 + SafeBook::INIT_SPACE,
        seeds = [b"book", vault.key().as_ref()], bump)]
    pub book: Box<Account<'info, SafeBook>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct LendDeposit<'info> {
    /// Owner or approved agent; checked in the handler. Pays for new position/book accounts.
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(mut, seeds = [b"vault", vault.owner.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(seeds = [b"executor_registry"], bump = executor_registry.bump)]
    pub executor_registry: Box<Account<'info, ExecutorRegistry>>,
    /// Current performance fee; a deposit locks this rate for the asset it adds.
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [b"market", market.market.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(init_if_needed, payer = authority, space = 8 + Position::INIT_SPACE,
        seeds = [b"position", vault.key().as_ref(), market.market.as_ref()], bump)]
    pub position: Box<Account<'info, Position>>,
    #[account(init_if_needed, payer = authority, space = 8 + SafeBook::INIT_SPACE,
        seeds = [b"book", vault.key().as_ref()], bump)]
    pub book: Box<Account<'info, SafeBook>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct LendWithdraw<'info> {
    /// Owner or approved agent; checked in the handler.
    pub authority: Signer<'info>,
    #[account(mut, seeds = [b"vault", vault.owner.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(seeds = [b"executor_registry"], bump = executor_registry.bump)]
    pub executor_registry: Box<Account<'info, ExecutorRegistry>>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [b"market", market.market.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [b"position", vault.key().as_ref(), market.market.as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, seeds = [b"book", vault.key().as_ref()], bump = book.bump)]
    pub book: Box<Account<'info, SafeBook>>,
    /// Treasury token account for the market asset; owner and mint are checked when a fee is due.
    #[account(mut)]
    pub treasury_asset_ata: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layouts_point_inside_their_account_lists() {
        for kind in [MarketKind::KaminoKVault, MarketKind::JupiterEarn] {
            for layout in [deposit_layout(kind), withdraw_layout(kind, false), withdraw_layout(kind, true)] {
                assert_eq!(layout.program, program_of(kind));
                for index in [layout.signer, layout.market, layout.asset_ata, layout.receipt_ata] {
                    assert!(index < layout.fixed);
                }
                assert_ne!(layout.asset_ata, layout.receipt_ata);
            }
        }
    }

    #[test]
    fn kamino_layouts_match_the_deployed_route() {
        assert_eq!(deposit_layout(MarketKind::KaminoKVault).discriminator, KVAULT_DEPOSIT);
        assert_eq!(withdraw_layout(MarketKind::KaminoKVault, true).fixed, KV_WITHDRAW_FULL_FIXED_ACCOUNTS);
        assert_eq!(withdraw_layout(MarketKind::KaminoKVault, false).discriminator, KVAULT_WITHDRAW_FROM_AVAILABLE);
    }

    #[test]
    fn executor_share_counts_every_position_and_idle_asset() {
        // 30 here, 70 in other positions, 0 idle: 30% of 100.
        assert!(within_share(30, 100, 0, 3_000));
        assert!(!within_share(31, 100, 0, 3_000));
        // Idle asset counts toward the Safe's size.
        assert!(within_share(30, 50, 50, 3_000));
        assert!(!within_share(1, 1, 0, 0));
    }

    #[test]
    fn executor_market_set_rejects_duplicates_zero_and_overflow() {
        let a = Pubkey::new_unique();
        let b = Pubkey::new_unique();
        validate_executor_markets(&[ExecutorMarket { market: a, max_bps: 5_000 }, ExecutorMarket { market: b, max_bps: 10_000 }]).unwrap();
        assert!(validate_executor_markets(&[ExecutorMarket { market: a, max_bps: 0 }]).is_err());
        assert!(validate_executor_markets(&[ExecutorMarket { market: a, max_bps: 10_001 }]).is_err());
        assert!(validate_executor_markets(&[ExecutorMarket { market: a, max_bps: 1 }, ExecutorMarket { market: a, max_bps: 2 }]).is_err());
        let nine: Vec<_> = (0..9).map(|_| ExecutorMarket { market: Pubkey::new_unique(), max_bps: 1 }).collect();
        assert!(validate_executor_markets(&nine).is_err());
    }

    #[test]
    fn migration_marker_is_read_only_from_the_tail() {
        let mut data = vec![0u8; VAULT_ACCOUNT_LEN];
        assert!(!is_migrated(&data));
        data[FEE_LOCK_OFFSET..FEE_LOCK_OFFSET + 4].copy_from_slice(&FEE_LOCK_MIGRATED_MAGIC.to_le_bytes());
        assert!(is_migrated(&data));
        assert!(load_fee_lock(&data, &Pubkey::new_unique(), 0, 2_000).is_err());
        assert!(!is_migrated(&data[..VAULT_ACCOUNT_LEN - 1]));
    }

    #[test]
    fn book_fits_its_reserved_space() {
        assert_eq!(SafeBook::INIT_SPACE, 1 + 32 + 8 + 2 + 4 + MAX_EXECUTOR_MARKETS * (32 + 2));
    }
}
