//! AgentVault — on-chain spending policy for AI agents on Stellar.
//!
//! The vault holds funds (a SEP-41 / SAC token, native XLM in the demo).
//! The owner registers agent sessions with a per-transaction cap, a daily
//! cap, an expiry, and a merchant allowlist. An agent can only move money
//! through `pay`, and the contract — not client code — enforces the policy.
//! A compromised agent key therefore cannot exceed its caps, pay a merchant
//! that is not allowlisted, or spend after expiry/revocation.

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

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Owner,
    Token,
    Agent(Address),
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
        if !policy.merchants.is_empty() && !policy.merchants.contains(&merchant) {
            return Err(Error::MerchantNotAllowed);
        }

        let today = Self::day_bucket(&env);
        if policy.day_bucket != today {
            policy.day_bucket = today;
            policy.spent_today = 0;
        }
        if policy.spent_today + amount > policy.daily_cap {
            return Err(Error::DailyCapExceeded);
        }

        let token = Self::token(env.clone())?;
        let vault = env.current_contract_address();
        token::Client::new(&env, &token).transfer(&vault, &merchant, &amount);

        policy.spent_today += amount;
        env.storage().persistent().set(&key, &policy);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);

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
