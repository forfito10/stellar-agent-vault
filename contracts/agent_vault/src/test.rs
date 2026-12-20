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

fn setup_two_agents(f: &Fixture) -> Address {
    let agent2 = Address::generate(&f.env);
    let merchants = Vec::from_array(&f.env, [f.merchant.clone()]);
    f.vault
        .set_agent(&f.agent, &100, &250, &expiry(f), &merchants);
    f.vault
        .set_agent(&agent2, &100, &250, &expiry(f), &merchants);
    agent2
}

#[test]
fn shared_task_budget_is_enforced_across_agents() {
    let f = setup();
    let agent2 = setup_two_agents(&f);
    let agents = Vec::from_array(&f.env, [f.agent.clone(), agent2.clone()]);
    let merchants = Vec::from_array(&f.env, [f.merchant.clone()]);
    f.vault.create_task(&1, &150, &expiry(&f), &agents, &merchants);

    // Two different agents draw down the same 150 budget.
    f.vault.pay_task(
        &f.agent,
        &1,
        &f.merchant,
        &60,
        &String::from_str(&f.env, "inv-a"),
    );
    f.vault.pay_task(
        &agent2,
        &1,
        &f.merchant,
        &80,
        &String::from_str(&f.env, "inv-b"),
    );
    let task = f.vault.get_task(&1).unwrap();
    assert_eq!(task.spent, 140);
    assert_eq!(f.vault.task_remaining(&1), 10);
    assert_eq!(f.token_client.balance(&f.merchant), 140);

    // 20 fits each agent's own caps, but not the shared remaining 10.
    let over = f.vault.try_pay_task(
        &agent2,
        &1,
        &f.merchant,
        &20,
        &String::from_str(&f.env, "inv-c"),
    );
    assert_eq!(over, Err(Ok(Error::TaskBudgetExceeded)));
    assert_eq!(f.token_client.balance(&f.merchant), 140);
}

#[test]
fn task_rejects_duplicate_invoice_and_strangers() {
    let f = setup();
    let agent2 = setup_two_agents(&f);
    let agents = Vec::from_array(&f.env, [f.agent.clone()]);
    let merchants = Vec::from_array(&f.env, [f.merchant.clone()]);
    f.vault.create_task(&7, &500, &expiry(&f), &agents, &merchants);

    f.vault.pay_task(
        &f.agent,
        &7,
        &f.merchant,
        &50,
        &String::from_str(&f.env, "inv-dup"),
    );
    let dup = f.vault.try_pay_task(
        &f.agent,
        &7,
        &f.merchant,
        &50,
        &String::from_str(&f.env, "inv-dup"),
    );
    assert_eq!(dup, Err(Ok(Error::DuplicateInvoice)));

    // agent2 has a policy but is not on this task.
    let not_on_task = f.vault.try_pay_task(
        &agent2,
        &7,
        &f.merchant,
        &10,
        &String::from_str(&f.env, "inv-z"),
    );
    assert_eq!(not_on_task, Err(Ok(Error::AgentNotOnTask)));

    let bad_merchant = f.vault.try_pay_task(
        &f.agent,
        &7,
        &f.stranger,
        &10,
        &String::from_str(&f.env, "inv-y"),
    );
    assert_eq!(bad_merchant, Err(Ok(Error::MerchantNotAllowed)));

    let missing = f.vault.try_pay_task(
        &f.agent,
        &99,
        &f.merchant,
        &10,
        &String::from_str(&f.env, "inv-w"),
    );
    assert_eq!(missing, Err(Ok(Error::TaskNotFound)));
}

#[test]
fn closed_and_expired_tasks_cannot_spend() {
    let f = setup();
    setup_two_agents(&f);
    let agents = Vec::from_array(&f.env, [f.agent.clone()]);
    let merchants = Vec::from_array(&f.env, [f.merchant.clone()]);
    f.vault.create_task(&3, &500, &expiry(&f), &agents, &merchants);
    f.vault.close_task(&3);
    let closed = f.vault.try_pay_task(
        &f.agent,
        &3,
        &f.merchant,
        &10,
        &String::from_str(&f.env, "inv-closed"),
    );
    assert_eq!(closed, Err(Ok(Error::TaskClosed)));

    f.vault.create_task(&4, &500, &expiry(&f), &agents, &merchants);
    f.env
        .ledger()
        .set_timestamp(f.env.ledger().timestamp() + 8 * DAY_SECONDS);
    let expired = f.vault.try_pay_task(
        &f.agent,
        &4,
        &f.merchant,
        &10,
        &String::from_str(&f.env, "inv-exp"),
    );
    // Task expiry is checked before the (also expired) agent policy.
    assert_eq!(expired, Err(Ok(Error::TaskExpired)));
}

#[test]
fn owner_can_withdraw() {
    let f = setup();
    f.vault.withdraw(&2_000);
    assert_eq!(f.vault.balance(), 3_000);
    assert_eq!(f.token_client.balance(&f.owner), 7_000);
}
