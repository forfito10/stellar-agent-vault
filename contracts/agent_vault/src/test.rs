use super::*;
use soroban_sdk::testutils::{Address as _, Ledger};
use soroban_sdk::{token, String, Vec};

struct Fixture {
    env: Env,
    owner: Address,
    agent: Address,
    merchant: Address,
    stranger: Address,
    vault: AgentVaultClient<'static>,
    token_client: token::Client<'static>,
}

fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_700_000_000);

    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let merchant = Address::generate(&env);
    let stranger = Address::generate(&env);

    let token_admin = Address::generate(&env);
    let token_id = env.register_stellar_asset_contract_v2(token_admin.clone());
    let token_client = token::Client::new(&env, &token_id.address());
    let token_admin_client = token::StellarAssetClient::new(&env, &token_id.address());
    token_admin_client.mint(&owner, &10_000);

    let vault_id = env.register(AgentVault, ());
    let vault = AgentVaultClient::new(&env, &vault_id);
    vault.init(&owner, &token_id.address());
    vault.deposit(&owner, &5_000);

    Fixture {
        env,
        owner,
        agent,
        merchant,
        stranger,
        vault,
        token_client,
    }
}

fn expiry(f: &Fixture) -> u64 {
    f.env.ledger().timestamp() + 7 * DAY_SECONDS
}

#[test]
fn pay_within_policy_succeeds_and_tracks_spend() {
    let f = setup();
    let merchants = Vec::from_array(&f.env, [f.merchant.clone()]);
    f.vault
        .set_agent(&f.agent, &100, &250, &expiry(&f), &merchants);

    f.vault.pay(
        &f.agent,
        &f.merchant,
        &60,
        &String::from_str(&f.env, "inv-1"),
    );
    f.vault.pay(
        &f.agent,
        &f.merchant,
        &40,
        &String::from_str(&f.env, "inv-2"),
    );

    assert_eq!(f.token_client.balance(&f.merchant), 100);
    assert_eq!(f.vault.balance(), 4_900);
    let policy = f.vault.get_policy(&f.agent).unwrap();
    assert_eq!(policy.spent_today, 100);
}

#[test]
fn per_tx_cap_is_enforced_on_chain() {
    let f = setup();
    let merchants = Vec::from_array(&f.env, [f.merchant.clone()]);
    f.vault
        .set_agent(&f.agent, &100, &250, &expiry(&f), &merchants);

    let result = f.vault.try_pay(
        &f.agent,
        &f.merchant,
        &101,
        &String::from_str(&f.env, "inv-big"),
    );
    assert_eq!(result, Err(Ok(Error::PerTxCapExceeded)));
    assert_eq!(f.token_client.balance(&f.merchant), 0);
}

#[test]
fn daily_cap_is_enforced_and_resets_next_day() {
    let f = setup();
    let merchants = Vec::from_array(&f.env, [f.merchant.clone()]);
    f.vault
        .set_agent(&f.agent, &100, &250, &expiry(&f), &merchants);

    f.vault.pay(&f.agent, &f.merchant, &100, &String::from_str(&f.env, "a"));
    f.vault.pay(&f.agent, &f.merchant, &100, &String::from_str(&f.env, "b"));
    let result = f
        .vault
        .try_pay(&f.agent, &f.merchant, &100, &String::from_str(&f.env, "c"));
    assert_eq!(result, Err(Ok(Error::DailyCapExceeded)));

    f.env
        .ledger()
        .set_timestamp(f.env.ledger().timestamp() + DAY_SECONDS);
    f.vault.pay(&f.agent, &f.merchant, &100, &String::from_str(&f.env, "d"));
    assert_eq!(f.token_client.balance(&f.merchant), 300);
}

#[test]
fn non_allowlisted_merchant_is_rejected() {
    let f = setup();
    let merchants = Vec::from_array(&f.env, [f.merchant.clone()]);
    f.vault
        .set_agent(&f.agent, &100, &250, &expiry(&f), &merchants);

    let result = f.vault.try_pay(
        &f.agent,
        &f.stranger,
        &10,
        &String::from_str(&f.env, "inv-x"),
    );
    assert_eq!(result, Err(Ok(Error::MerchantNotAllowed)));
}

#[test]
fn empty_allowlist_allows_any_merchant() {
    let f = setup();
    let merchants = Vec::new(&f.env);
    f.vault
        .set_agent(&f.agent, &100, &250, &expiry(&f), &merchants);
    f.vault.pay(
        &f.agent,
        &f.stranger,
        &10,
        &String::from_str(&f.env, "inv-any"),
    );
    assert_eq!(f.token_client.balance(&f.stranger), 10);
}

#[test]
fn revoked_and_paused_and_expired_agents_cannot_pay() {
    let f = setup();
    let merchants = Vec::from_array(&f.env, [f.merchant.clone()]);
    f.vault
        .set_agent(&f.agent, &100, &250, &expiry(&f), &merchants);

    f.vault.set_paused(&f.agent, &true);
    let paused = f
        .vault
        .try_pay(&f.agent, &f.merchant, &10, &String::from_str(&f.env, "p"));
    assert_eq!(paused, Err(Ok(Error::AgentPaused)));

    f.vault.set_paused(&f.agent, &false);
    f.env
        .ledger()
        .set_timestamp(f.env.ledger().timestamp() + 8 * DAY_SECONDS);
    let expired = f
        .vault
        .try_pay(&f.agent, &f.merchant, &10, &String::from_str(&f.env, "e"));
    assert_eq!(expired, Err(Ok(Error::AgentExpired)));

    f.vault.revoke(&f.agent);
    let revoked = f
        .vault
        .try_pay(&f.agent, &f.merchant, &10, &String::from_str(&f.env, "r"));
    assert_eq!(revoked, Err(Ok(Error::AgentNotFound)));
}

#[test]
fn invalid_policies_are_rejected() {
    let f = setup();
    let merchants = Vec::new(&f.env);
    // per-tx cap above daily cap
    let bad = f
        .vault
        .try_set_agent(&f.agent, &300, &250, &expiry(&f), &merchants);
    assert_eq!(bad, Err(Ok(Error::InvalidPolicy)));
    // expiry in the past
    let past = f.env.ledger().timestamp() - 1;
    let bad2 = f
        .vault
        .try_set_agent(&f.agent, &100, &250, &past, &merchants);
    assert_eq!(bad2, Err(Ok(Error::InvalidPolicy)));
}

#[test]
fn owner_can_withdraw() {
    let f = setup();
    f.vault.withdraw(&2_000);
    assert_eq!(f.vault.balance(), 3_000);
    assert_eq!(f.token_client.balance(&f.owner), 7_000);
}
