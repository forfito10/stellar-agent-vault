//! AgentVault — shared on-chain task budgets for teams of AI agents.
//!
//! AgentVault gives a team of autonomous AI agents one shared, on-chain
//! spending budget for each task. The vault holds funds (a SEP-41 / SAC
//! token, native XLM in the demo). The owner funds a task with a total
//! budget and registers the agents allowed to spend against it; every
//! `pay_task` call draws down the same shared remaining budget, so the
//! owner sees one total task cost instead of N separate agent allowances.
//! Per-agent sessions (per-transaction cap, daily cap per UTC day until
//! expiry or revocation, merchant allowlist) still apply on top. An agent
//! can only move money through `pay` / `pay_task`, and the contract — not
//! client code — enforces both layers.

#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Env,
    String, Vec,
};

const DAY_SECONDS: u64 = 86_400;
const TTL_THRESHOLD: u32 = 100_000;
const TTL_EXTEND: u32 = 200_000;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    Unauthorized = 3,
    AgentNotFound = 4,
    AgentPaused = 5,
    AgentExpired = 6,
    InvalidAmount = 7,
    PerTxCapExceeded = 8,
    DailyCapExceeded = 9,
    MerchantNotAllowed = 10,
    InvalidPolicy = 11,
    TaskNotFound = 12,
    TaskClosed = 13,
    TaskExpired = 14,
    AgentNotOnTask = 15,
    TaskBudgetExceeded = 16,
    DuplicateInvoice = 17,
    TaskAlreadyExists = 18,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentPolicy {
    pub per_tx_cap: i128,
    pub daily_cap: i128,
    pub spent_today: i128,
    pub day_bucket: u64,
    pub expiry: u64,
    pub paused: bool,
    pub merchants: Vec<Address>,
}


/// A shared task budget: several agents spend against one `budget`;
/// `spent` is the team's total cost for the task so far.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Task {
    pub budget: i128,
    pub spent: i128,
    pub expiry: u64,
    pub closed: bool,
    pub agents: Vec<Address>,
    pub merchants: Vec<Address>,
    /// Invoice memos already paid under this task (duplicate-purchase guard).
    pub paid_memos: Vec<String>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Deposit {
    #[topic]
    pub from: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Withdraw {
    #[topic]
    pub owner: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SetAgent {
    #[topic]
    pub agent: Address,
    pub per_tx_cap: i128,
    pub daily_cap: i128,
    pub expiry: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Paused {
    #[topic]
    pub agent: Address,
    pub paused: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Revoke {
    #[topic]
    pub agent: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Pay {
    #[topic]
    pub agent: Address,
    #[topic]
    pub merchant: Address,
    pub amount: i128,
    pub memo: String,
    pub spent_today: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CreateTask {
    #[topic]
    pub task_id: u64,
    pub budget: i128,
    pub expiry: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CloseTask {
    #[topic]
    pub task_id: u64,
    pub spent: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayTask {
    #[topic]
    pub agent: Address,
    #[topic]
    pub merchant: Address,
    pub amount: i128,
    pub memo: String,
    pub task_id: u64,
    pub task_spent: i128,
    pub task_remaining: i128,
    pub spent_today: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Owner,
    Token,
    Agent(Address),
    Task(u64),
}

#[contract]
pub struct AgentVault;

#[contractimpl]
impl AgentVault {
    /// Initialize the vault with an owner and the SAC token it holds.
    pub fn init(env: Env, owner: Address, token: Address) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Owner) {
            return Err(Error::AlreadyInitialized);
        }
        env.storage().instance().set(&DataKey::Owner, &owner);
        env.storage().instance().set(&DataKey::Token, &token);
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
        Ok(())
    }

    /// Deposit funds into the vault. Anyone may fund it; only the owner
    /// controls policy and withdrawals.
    pub fn deposit(env: Env, from: Address, amount: i128) -> Result<(), Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        from.require_auth();
        let token = Self::token(env.clone())?;
        let vault = env.current_contract_address();
        token::Client::new(&env, &token).transfer(&from, &vault, &amount);
        Deposit { from, amount }.publish(&env);
        Ok(())
    }

    /// Withdraw funds back to the owner.
    pub fn withdraw(env: Env, amount: i128) -> Result<(), Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let owner = Self::owner(env.clone())?;
        owner.require_auth();
        let token = Self::token(env.clone())?;
        let vault = env.current_contract_address();
        token::Client::new(&env, &token).transfer(&vault, &owner, &amount);
        Withdraw { owner, amount }.publish(&env);
        Ok(())
    }

    /// Register or replace an agent session policy. Owner only.
    /// Replacing a policy resets the agent's spent-today counter.
    /// An empty `merchants` list means any merchant is allowed.
    pub fn set_agent(
        env: Env,
        agent: Address,
        per_tx_cap: i128,
        daily_cap: i128,
        expiry: u64,
        merchants: Vec<Address>,
    ) -> Result<(), Error> {
        let owner = Self::owner(env.clone())?;
        owner.require_auth();
        if per_tx_cap <= 0 || daily_cap <= 0 || per_tx_cap > daily_cap {
            return Err(Error::InvalidPolicy);
        }
        if expiry <= env.ledger().timestamp() {
            return Err(Error::InvalidPolicy);
        }
        let policy = AgentPolicy {
            per_tx_cap,
            daily_cap,
            spent_today: 0,
            day_bucket: Self::day_bucket(&env),
            expiry,
            paused: false,
            merchants,
        };
        let key = DataKey::Agent(agent.clone());
        env.storage().persistent().set(&key, &policy);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
        SetAgent {
            agent,
            per_tx_cap,
            daily_cap,
            expiry,
        }
        .publish(&env);
        Ok(())
    }

    /// Pause or unpause an agent session without deleting its policy.
    pub fn set_paused(env: Env, agent: Address, paused: bool) -> Result<(), Error> {
        let owner = Self::owner(env.clone())?;
        owner.require_auth();
        let key = DataKey::Agent(agent.clone());
        let mut policy: AgentPolicy = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::AgentNotFound)?;
        policy.paused = paused;
        env.storage().persistent().set(&key, &policy);
        Paused { agent, paused }.publish(&env);
        Ok(())
    }

    /// Revoke an agent session entirely. Owner only.
    pub fn revoke(env: Env, agent: Address) -> Result<(), Error> {
        let owner = Self::owner(env.clone())?;
        owner.require_auth();
        let key = DataKey::Agent(agent.clone());
        if !env.storage().persistent().has(&key) {
            return Err(Error::AgentNotFound);
        }
        env.storage().persistent().remove(&key);
        Revoke { agent }.publish(&env);
        Ok(())
    }

    /// Pay a merchant from the vault under the agent's policy.
    /// This is the only way an agent can move vault funds.
    pub fn pay(
        env: Env,
        agent: Address,
        merchant: Address,
        amount: i128,
        memo: String,
    ) -> Result<(), Error> {
        agent.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let mut policy = Self::checked_policy(&env, &agent, &merchant, amount)?;

        let token = Self::token(env.clone())?;
        let vault = env.current_contract_address();
        token::Client::new(&env, &token).transfer(&vault, &merchant, &amount);

        policy.spent_today += amount;
        Self::store_policy(&env, &agent, &policy);

        Pay {
            agent,
            merchant,
            amount,
            memo,
            spent_today: policy.spent_today,
        }
        .publish(&env);
        Ok(())
    }

    /// Create a shared task budget. Owner only. Every agent in `agents`
    /// may spend against the same `budget` via `pay_task`; the task's
    /// remaining budget (budget − spent) is enforced on-chain across all
    /// of them. An empty `merchants` list means any merchant is allowed.
    pub fn create_task(
        env: Env,
        task_id: u64,
        budget: i128,
        expiry: u64,
        agents: Vec<Address>,
        merchants: Vec<Address>,
    ) -> Result<(), Error> {
        let owner = Self::owner(env.clone())?;
        owner.require_auth();
        if budget <= 0 || agents.is_empty() || expiry <= env.ledger().timestamp() {
            return Err(Error::InvalidPolicy);
        }
        let key = DataKey::Task(task_id);
        if env.storage().persistent().has(&key) {
            return Err(Error::TaskAlreadyExists);
        }
        let task = Task {
            budget,
            spent: 0,
            expiry,
            closed: false,
            agents,
            merchants,
            paid_memos: Vec::new(&env),
        };
        env.storage().persistent().set(&key, &task);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
        CreateTask {
            task_id,
            budget,
            expiry,
        }
        .publish(&env);
        Ok(())
    }

    /// Close a task so no further `pay_task` calls can spend against it.
    pub fn close_task(env: Env, task_id: u64) -> Result<(), Error> {
        let owner = Self::owner(env.clone())?;
        owner.require_auth();
        let key = DataKey::Task(task_id);
        let mut task: Task = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::TaskNotFound)?;
        task.closed = true;
        env.storage().persistent().set(&key, &task);
        CloseTask {
            task_id,
            spent: task.spent,
        }
        .publish(&env);
        Ok(())
    }

    /// Pay a merchant against a shared task budget. Enforces, in order:
    /// task exists → not closed → not expired → agent is on the task →
    /// merchant allowed by the task → invoice memo not already paid under
    /// this task → amount fits the shared remaining budget → the agent's
    /// own session policy (per-tx cap, daily cap per UTC day, allowlist).
    pub fn pay_task(
        env: Env,
        agent: Address,
        task_id: u64,
        merchant: Address,
        amount: i128,
        memo: String,
    ) -> Result<(), Error> {
        agent.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let task_key = DataKey::Task(task_id);
        let mut task: Task = env
            .storage()
            .persistent()
            .get(&task_key)
            .ok_or(Error::TaskNotFound)?;
        if task.closed {
            return Err(Error::TaskClosed);
        }
        if env.ledger().timestamp() > task.expiry {
            return Err(Error::TaskExpired);
        }
        if !task.agents.contains(&agent) {
            return Err(Error::AgentNotOnTask);
        }
        if !task.merchants.is_empty() && !task.merchants.contains(&merchant) {
            return Err(Error::MerchantNotAllowed);
        }
        if task.paid_memos.contains(&memo) {
            return Err(Error::DuplicateInvoice);
        }
        if task.spent + amount > task.budget {
            return Err(Error::TaskBudgetExceeded);
        }

        let mut policy = Self::checked_policy(&env, &agent, &merchant, amount)?;

        let token = Self::token(env.clone())?;
        let vault = env.current_contract_address();
        token::Client::new(&env, &token).transfer(&vault, &merchant, &amount);

        policy.spent_today += amount;
        Self::store_policy(&env, &agent, &policy);

        task.spent += amount;
        task.paid_memos.push_back(memo.clone());
        let task_remaining = task.budget - task.spent;
        env.storage().persistent().set(&task_key, &task);
        env.storage()
            .persistent()
            .extend_ttl(&task_key, TTL_THRESHOLD, TTL_EXTEND);

        PayTask {
            agent,
            merchant,
            amount,
            memo,
            task_id,
            task_spent: task.spent,
            task_remaining,
            spent_today: policy.spent_today,
        }
        .publish(&env);
        Ok(())
    }

    /// Read a task (budget, team spent so far, agents, paid memos).
    pub fn get_task(env: Env, task_id: u64) -> Option<Task> {
        env.storage().persistent().get(&DataKey::Task(task_id))
    }

    /// Shared remaining budget for a task (budget − spent).
    pub fn task_remaining(env: Env, task_id: u64) -> Result<i128, Error> {
        let task: Task = env
            .storage()
            .persistent()
            .get(&DataKey::Task(task_id))
            .ok_or(Error::TaskNotFound)?;
        Ok(task.budget - task.spent)
    }

    /// Load an agent policy and validate a payment against it (no writes;
    /// the daily counter is rolled to today in memory only).
    fn checked_policy(
        env: &Env,
        agent: &Address,
        merchant: &Address,
        amount: i128,
    ) -> Result<AgentPolicy, Error> {
        let key = DataKey::Agent(agent.clone());
        let mut policy: AgentPolicy = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::AgentNotFound)?;
        if policy.paused {
            return Err(Error::AgentPaused);
        }
        if env.ledger().timestamp() > policy.expiry {
            return Err(Error::AgentExpired);
        }
        if amount > policy.per_tx_cap {
            return Err(Error::PerTxCapExceeded);
        }
        if !policy.merchants.is_empty() && !policy.merchants.contains(merchant) {
            return Err(Error::MerchantNotAllowed);
        }
        let today = Self::day_bucket(env);
        if policy.day_bucket != today {
            policy.day_bucket = today;
            policy.spent_today = 0;
        }
        if policy.spent_today + amount > policy.daily_cap {
            return Err(Error::DailyCapExceeded);
        }
        Ok(policy)
    }

    fn store_policy(env: &Env, agent: &Address, policy: &AgentPolicy) {
        let key = DataKey::Agent(agent.clone());
        env.storage().persistent().set(&key, policy);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
    }

    /// Read an agent's policy, with the daily counter rolled to today.
    pub fn get_policy(env: Env, agent: Address) -> Option<AgentPolicy> {
        let key = DataKey::Agent(agent);
        let mut policy: AgentPolicy = env.storage().persistent().get(&key)?;
        let today = Self::day_bucket(&env);
        if policy.day_bucket != today {
            policy.day_bucket = today;
            policy.spent_today = 0;
        }
        Some(policy)
    }

    /// Vault token balance.
    pub fn balance(env: Env) -> Result<i128, Error> {
        let token = Self::token(env.clone())?;
        let vault = env.current_contract_address();
        Ok(token::Client::new(&env, &token).balance(&vault))
    }

    /// The vault owner.
    pub fn owner(env: Env) -> Result<Address, Error> {
        env.storage()
            .instance()
            .get(&DataKey::Owner)
            .ok_or(Error::NotInitialized)
    }

    /// The SAC token this vault holds.
    pub fn token(env: Env) -> Result<Address, Error> {
        env.storage()
            .instance()
            .get(&DataKey::Token)
            .ok_or(Error::NotInitialized)
    }

    fn day_bucket(env: &Env) -> u64 {
        env.ledger().timestamp() / DAY_SECONDS
    }
}

#[cfg(test)]
mod test;
