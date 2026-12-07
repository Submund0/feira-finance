//! Testes end-to-end dos programas NoraDefi (pool USDC/BRS + stake) no LiteSVM.
//! Inclui testes de ataque. Rode com `cargo run --release` depois de compilar os .so.

use {
    litesvm::LiteSVM,
    solana_account::Account,
    solana_address::{address, Address},
    solana_clock::Clock,
    solana_instruction::{account_meta::AccountMeta, Instruction},
    solana_keypair::Keypair,
    solana_message::Message,
    solana_signer::Signer,
    solana_transaction::Transaction,
    std::path::PathBuf,
};

const TOKEN: Address = address!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN22: Address = address!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

const USDC: u64 = 1_000_000; // 6 decimais
const BRS: u64 = 1_000_000; // 6 decimais (ajuste quando confirmar o mint real)

fn load_so(name: &str) -> Vec<u8> {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("build").join(name);
    std::fs::read(&p).unwrap_or_else(|e| panic!("{}: {e}", p.display()))
}

fn send(svm: &mut LiteSVM, payer: &Keypair, extra: &[&Keypair], ix: Instruction) -> litesvm::types::TransactionResult {
    svm.expire_blockhash();
    let bh = svm.latest_blockhash();
    let msg = Message::new(&[ix], Some(&payer.pubkey()));
    let mut s: Vec<&Keypair> = vec![payer];
    s.extend_from_slice(extra);
    svm.send_transaction(Transaction::new(&s, msg, bh))
}

fn create_mint_full(svm: &mut LiteSVM, payer: &Keypair, prog: Address, auth: Address, dec: u8, freeze: Option<Address>) -> Address {
    let m = Address::new_unique();
    svm.set_account(m, Account { lamports: 10_000_000, data: vec![0; 82], owner: prog, ..Default::default() }).unwrap();
    let mut d = vec![20u8, dec];
    d.extend_from_slice(auth.as_ref());
    match freeze {
        Some(f) => { d.push(1); d.extend_from_slice(f.as_ref()); }
        None => d.push(0),
    }
    send(svm, payer, &[], Instruction { program_id: prog, accounts: vec![AccountMeta::new(m, false)], data: d }).expect("mint init");
    m
}
fn create_mint(svm: &mut LiteSVM, payer: &Keypair, prog: Address, auth: Address, dec: u8) -> Address {
    create_mint_full(svm, payer, prog, auth, dec, None)
}

fn create_ta(svm: &mut LiteSVM, payer: &Keypair, prog: Address, mint: Address, owner: Address) -> Address {
    let a = Address::new_unique();
    svm.set_account(a, Account { lamports: 10_000_000, data: vec![0; 165], owner: prog, ..Default::default() }).unwrap();
    let mut d = vec![18u8];
    d.extend_from_slice(owner.as_ref());
    send(svm, payer, &[], Instruction {
        program_id: prog,
        accounts: vec![AccountMeta::new(a, false), AccountMeta::new_readonly(mint, false)],
        data: d,
    }).expect("ta init");
    a
}

fn mint_to(svm: &mut LiteSVM, payer: &Keypair, prog: Address, mint: Address, dst: Address, amt: u64) {
    let mut d = vec![7u8];
    d.extend_from_slice(&amt.to_le_bytes());
    send(svm, payer, &[], Instruction {
        program_id: prog,
        accounts: vec![AccountMeta::new(mint, false), AccountMeta::new(dst, false), AccountMeta::new_readonly(payer.pubkey(), true)],
        data: d,
    }).expect("mint_to");
}

fn bal(svm: &LiteSVM, a: &Address) -> u64 {
    u64::from_le_bytes(svm.get_account(a).unwrap().data[64..72].try_into().unwrap())
}
fn rd(svm: &LiteSVM, a: &Address, off: usize) -> u64 {
    u64::from_le_bytes(svm.get_account(a).unwrap().data[off..off + 8].try_into().unwrap())
}

fn set_time(svm: &mut LiteSVM, ts: i64) {
    let mut c = svm.get_sysvar::<Clock>();
    c.unix_timestamp = ts;
    c.slot += 1;
    svm.set_sysvar::<Clock>(&c);
}

fn ix_data(op: u8, fields: &[u64]) -> Vec<u8> {
    let mut d = vec![op];
    for f in fields { d.extend_from_slice(&f.to_le_bytes()); }
    d
}

macro_rules! check {
    ($ok:expr, $name:expr) => {{
        assert!($ok, "FALHOU: {}", $name);
        println!("  [OK] {}", $name);
    }};
}

// ───────────────────────────────── POOL ─────────────────────────────────

struct PoolEnv {
    svm: LiteSVM,
    payer: Keypair,
    prog: Address,
    pool: Address,
    pda: Address,
    usdc: Address,
    brs: Address,
    vault_a: Address,
    vault_b: Address,
    lp: Address,
}

fn liq_accounts(e: &PoolEnv, user: &Address, ua: Address, ub: Address, ulp: Address) -> Vec<AccountMeta> {
    vec![
        AccountMeta::new_readonly(*user, true),
        AccountMeta::new(e.pool, false),
        AccountMeta::new_readonly(e.pda, false),
        AccountMeta::new_readonly(e.usdc, false),
        AccountMeta::new_readonly(e.brs, false),
        AccountMeta::new(e.vault_a, false),
        AccountMeta::new(e.vault_b, false),
        AccountMeta::new(ua, false),
        AccountMeta::new(ub, false),
        AccountMeta::new(e.lp, false),
        AccountMeta::new(ulp, false),
        AccountMeta::new_readonly(TOKEN, false),
        AccountMeta::new_readonly(TOKEN22, false),
        AccountMeta::new_readonly(TOKEN, false),
    ]
}

fn swap_ix(e: &PoolEnv, user: &Address, dir: u8, amt: u64, min_out: u64, ua: Address, ub: Address) -> Instruction {
    let (mi, mo, vi, vo, ui, uo, ti, to) = if dir == 0 {
        (e.usdc, e.brs, e.vault_a, e.vault_b, ua, ub, TOKEN, TOKEN22)
    } else {
        (e.brs, e.usdc, e.vault_b, e.vault_a, ub, ua, TOKEN22, TOKEN)
    };
    let mut d = vec![2u8, dir];
    d.extend_from_slice(&amt.to_le_bytes());
    d.extend_from_slice(&min_out.to_le_bytes());
    Instruction {
        program_id: e.prog,
        accounts: vec![
            AccountMeta::new_readonly(*user, true),
            AccountMeta::new(e.pool, false),
            AccountMeta::new_readonly(e.pda, false),
            AccountMeta::new_readonly(mi, false),
            AccountMeta::new_readonly(mo, false),
            AccountMeta::new(vi, false),
            AccountMeta::new(vo, false),
            AccountMeta::new(ui, false),
            AccountMeta::new(uo, false),
            AccountMeta::new_readonly(ti, false),
            AccountMeta::new_readonly(to, false),
        ],
        data: d,
    }
}

fn init_ix(prog: Address, payer: Address, pool: Address, pda: Address, ma: Address, mb: Address,
           va: Address, vb: Address, lp: Address, bump: u8, fee: u16) -> Instruction {
    let mut d = vec![0u8, bump];
    d.extend_from_slice(&fee.to_le_bytes());
    Instruction {
        program_id: prog,
        accounts: vec![
            AccountMeta::new(payer, true),
            AccountMeta::new(pool, true),
            AccountMeta::new_readonly(pda, false),
            AccountMeta::new_readonly(ma, false),
            AccountMeta::new_readonly(mb, false),
            AccountMeta::new(va, false),
            AccountMeta::new(vb, false),
            AccountMeta::new_readonly(lp, false),
            AccountMeta::new_readonly(TOKEN, false),
            AccountMeta::new_readonly(TOKEN22, false),
        ],
        data: d,
    }
}

fn new_pool_account(svm: &mut LiteSVM, prog: Address) -> Keypair {
    let kp = Keypair::new();
    svm.set_account(kp.pubkey(), Account { lamports: 10_000_000, data: vec![0; 160], owner: prog, ..Default::default() }).unwrap();
    kp
}

fn test_pool() {
    println!("\n== Pool USDC/BRS ==");
    let so = load_so("nora_pool.so");
    let mut svm = LiteSVM::new();
    let payer = Keypair::new();
    let prog = Address::new_unique();
    svm.add_program(prog, &so).unwrap();
    svm.airdrop(&payer.pubkey(), 50_000_000_000).unwrap();

    // USDC = SPL Token clássico; BRS = Token-2022 (cobre os dois programas de token)
    let usdc = create_mint(&mut svm, &payer, TOKEN, payer.pubkey(), 6);
    let brs = create_mint(&mut svm, &payer, TOKEN22, payer.pubkey(), 6);

    let pool_kp = new_pool_account(&mut svm, prog);
    let pool = pool_kp.pubkey();
    let (pda, bump) = Address::find_program_address(&[b"pool", pool.as_ref()], &prog);
    let vault_a = create_ta(&mut svm, &payer, TOKEN, usdc, pda);
    let vault_b = create_ta(&mut svm, &payer, TOKEN22, brs, pda);
    let lp = create_mint(&mut svm, &payer, TOKEN, pda, 6);

    // ── Ataques na inicialização ──
    {
        let attacker = Keypair::new();
        svm.airdrop(&attacker.pubkey(), 1_000_000_000).unwrap();
        // vault de outra pessoa
        let evil_va = create_ta(&mut svm, &payer, TOKEN, usdc, attacker.pubkey());
        let r = send(&mut svm, &payer, &[&pool_kp], init_ix(prog, payer.pubkey(), pool, pda, usdc, brs, evil_va, vault_b, lp, bump, 30));
        check!(r.is_err(), "rejeita InitPool com vault que não pertence ao PDA");
        // pdaAuth falso
        let fake = Address::new_unique();
        let r = send(&mut svm, &payer, &[&pool_kp], init_ix(prog, payer.pubkey(), pool, fake, usdc, brs, vault_a, vault_b, lp, bump, 30));
        check!(r.is_err(), "rejeita InitPool com pdaAuth falso");
        // sem assinatura da conta da pool (front-run)
        let mut ix = init_ix(prog, attacker.pubkey(), pool, pda, usdc, brs, vault_a, vault_b, lp, bump, 30);
        ix.accounts[1].is_signer = false;
        let r = send(&mut svm, &attacker, &[], ix);
        check!(r.is_err(), "rejeita InitPool sem assinatura da conta da pool (anti front-run)");
        // mint de LP com freeze authority
        let lp_freeze = create_mint_full(&mut svm, &payer, TOKEN, pda, 6, Some(attacker.pubkey()));
        let r = send(&mut svm, &payer, &[&pool_kp], init_ix(prog, payer.pubkey(), pool, pda, usdc, brs, vault_a, vault_b, lp_freeze, bump, 30));
        check!(r.is_err(), "rejeita mint de LP com freeze authority");
        // mint de LP com autoridade errada
        let lp_bad = create_mint(&mut svm, &payer, TOKEN, attacker.pubkey(), 6);
        let r = send(&mut svm, &payer, &[&pool_kp], init_ix(prog, payer.pubkey(), pool, pda, usdc, brs, vault_a, vault_b, lp_bad, bump, 30));
        check!(r.is_err(), "rejeita mint de LP cuja autoridade não é o PDA");
        // taxa acima de 10%
        let r = send(&mut svm, &payer, &[&pool_kp], init_ix(prog, payer.pubkey(), pool, pda, usdc, brs, vault_a, vault_b, lp, bump, 1001));
        check!(r.is_err(), "rejeita taxa > 10%");
    }

    let m_init = send(&mut svm, &payer, &[&pool_kp], init_ix(prog, payer.pubkey(), pool, pda, usdc, brs, vault_a, vault_b, lp, bump, 30))
        .expect("InitPool");
    check!(true, format!("InitPool (taxa 0,30%) — {} CUs", m_init.compute_units_consumed));
    let r = send(&mut svm, &payer, &[&pool_kp], init_ix(prog, payer.pubkey(), pool, pda, usdc, brs, vault_a, vault_b, lp, bump, 30));
    check!(r.is_err(), "rejeita InitPool repetido");

    let mut e = PoolEnv { svm, payer, prog, pool, pda, usdc, brs, vault_a, vault_b, lp };

    // ── Alice: primeiro depósito GRANDE (o exemplo original estourava u64 aqui) ──
    let alice = Keypair::new();
    e.svm.airdrop(&alice.pubkey(), 1_000_000_000).unwrap();
    let a_usdc = create_ta(&mut e.svm, &e.payer, TOKEN, e.usdc, alice.pubkey());
    let a_brs = create_ta(&mut e.svm, &e.payer, TOKEN22, e.brs, alice.pubkey());
    let a_lp = create_ta(&mut e.svm, &e.payer, TOKEN, e.lp, alice.pubkey());
    mint_to(&mut e.svm, &e.payer, TOKEN, e.usdc, a_usdc, 100_000 * USDC);
    mint_to(&mut e.svm, &e.payer, TOKEN22, e.brs, a_brs, 600_000 * BRS);

    let accs = liq_accounts(&e, &alice.pubkey(), a_usdc, a_brs, a_lp);
    let m_add = send(&mut e.svm, &e.payer, &[&alice], Instruction {
        program_id: e.prog, accounts: accs, data: ix_data(1, &[10_000 * USDC, 54_000 * BRS, 0]),
    }).expect("AddLiquidity inicial");
    check!(bal(&e.svm, &e.vault_a) == 10_000 * USDC && bal(&e.svm, &e.vault_b) == 54_000 * BRS,
        format!("1º depósito 10.000 USDC + 54.000 BRS (preço 5,40) sem overflow — {} CUs", m_add.compute_units_consumed));
    check!(bal(&e.svm, &a_lp) == 10_000 * USDC - 1000, "Alice recebe LP − 1000 (MIN_LIQ travado)");

    // ── Bob: depósito proporcional com excesso de BRS ──
    let bob = Keypair::new();
    e.svm.airdrop(&bob.pubkey(), 1_000_000_000).unwrap();
    let b_usdc = create_ta(&mut e.svm, &e.payer, TOKEN, e.usdc, bob.pubkey());
    let b_brs = create_ta(&mut e.svm, &e.payer, TOKEN22, e.brs, bob.pubkey());
    let b_lp = create_ta(&mut e.svm, &e.payer, TOKEN, e.lp, bob.pubkey());
    mint_to(&mut e.svm, &e.payer, TOKEN, e.usdc, b_usdc, 10_000 * USDC);
    mint_to(&mut e.svm, &e.payer, TOKEN22, e.brs, b_brs, 60_000 * BRS);
    let accs = liq_accounts(&e, &bob.pubkey(), b_usdc, b_brs, b_lp);
    send(&mut e.svm, &e.payer, &[&bob], Instruction {
        program_id: e.prog, accounts: accs, data: ix_data(1, &[1_000 * USDC, 9_999 * BRS, 0]),
    }).expect("AddLiquidity Bob");
    check!(bal(&e.svm, &b_usdc) == 9_000 * USDC && bal(&e.svm, &b_brs) == 60_000 * BRS - 5_400 * BRS,
        "Bob paga só 1.000 USDC + 5.400 BRS (excesso de BRS não é cobrado)");
    check!(bal(&e.svm, &b_lp) == 1_000 * USDC, "Bob recebe LP proporcional exato");

    // ── Carol: swaps ──
    let carol = Keypair::new();
    e.svm.airdrop(&carol.pubkey(), 1_000_000_000).unwrap();
    let c_usdc = create_ta(&mut e.svm, &e.payer, TOKEN, e.usdc, carol.pubkey());
    let c_brs = create_ta(&mut e.svm, &e.payer, TOKEN22, e.brs, carol.pubkey());
    mint_to(&mut e.svm, &e.payer, TOKEN, e.usdc, c_usdc, 1_000 * USDC);

    let (ra, rb) = (rd(&e.svm, &e.pool, 104), rd(&e.svm, &e.pool, 112));
    let k0 = ra as u128 * rb as u128;
    let amt = 100 * USDC;
    let after_fee = amt as u128 * 9970 / 10000;
    let expect = (after_fee * rb as u128 / (ra as u128 + after_fee)) as u64;
    let m_swap = { let ix = swap_ix(&e, &carol.pubkey(), 0, amt, expect, c_usdc, c_brs); send(&mut e.svm, &e.payer, &[&carol], ix) }.expect("swap USDC→BRS");
    check!(bal(&e.svm, &c_brs) == expect,
        format!("swap 100 USDC → {:.4} BRS (fórmula exata) — {} CUs", expect as f64 / 1e6, m_swap.compute_units_consumed));
    let k1 = rd(&e.svm, &e.pool, 104) as u128 * rd(&e.svm, &e.pool, 112) as u128;
    check!(k1 >= k0, "k não diminuiu depois do swap (o teorema swap_preserves_k na prática)");

    let r = { let ix = swap_ix(&e, &carol.pubkey(), 1, 100 * BRS, 1_000 * USDC, c_usdc, c_brs); send(&mut e.svm, &e.payer, &[&carol], ix) };
    check!(r.is_err(), "slippage: rejeita swap quando a saída fica abaixo de minOut");
    { let ix = swap_ix(&e, &carol.pubkey(), 1, 200 * BRS, 1, c_usdc, c_brs); send(&mut e.svm, &e.payer, &[&carol], ix) }.expect("swap BRS→USDC");
    check!(true, "swap 200 BRS → USDC");

    // swap com vaults invertidos (tentar pagar com o vault errado)
    let mut bad = swap_ix(&e, &carol.pubkey(), 0, 10 * USDC, 1, c_usdc, c_brs);
    bad.accounts.swap(5, 6);
    let r = send(&mut e.svm, &e.payer, &[&carol], bad);
    check!(r.is_err(), "rejeita swap com vaults trocados");

    // vault de saída falso (conta do atacante)
    let mut bad = swap_ix(&e, &carol.pubkey(), 0, 10 * USDC, 1, c_usdc, c_brs);
    bad.accounts[6] = AccountMeta::new(c_brs, false);
    let r = send(&mut e.svm, &e.payer, &[&carol], bad);
    check!(r.is_err(), "rejeita swap com vault de saída falso");

    // ── Mallory: tenta drenar sem ter LP (o bug do exemplo original) ──
    let mallory = Keypair::new();
    e.svm.airdrop(&mallory.pubkey(), 1_000_000_000).unwrap();
    let m_usdc = create_ta(&mut e.svm, &e.payer, TOKEN, e.usdc, mallory.pubkey());
    let m_brs = create_ta(&mut e.svm, &e.payer, TOKEN22, e.brs, mallory.pubkey());
    let m_lp = create_ta(&mut e.svm, &e.payer, TOKEN, e.lp, mallory.pubkey());
    let accs = liq_accounts(&e, &mallory.pubkey(), m_usdc, m_brs, m_lp);
    let r = send(&mut e.svm, &e.payer, &[&mallory], Instruction { program_id: e.prog, accounts: accs, data: ix_data(3, &[5_000 * USDC, 0, 0]) });
    check!(r.is_err() && bal(&e.svm, &m_usdc) == 0, "Mallory sem LP NÃO consegue sacar liquidez");
    // queimar o LP da Alice assinando como Mallory
    let accs = liq_accounts(&e, &mallory.pubkey(), m_usdc, m_brs, a_lp);
    let r = send(&mut e.svm, &e.payer, &[&mallory], Instruction { program_id: e.prog, accounts: accs, data: ix_data(3, &[5_000 * USDC, 0, 0]) });
    check!(r.is_err(), "Mallory não consegue queimar o LP da Alice");

    // ── Alice saca metade ──
    let lp_sup = rd(&e.svm, &e.pool, 120);
    let (ra, rb) = (rd(&e.svm, &e.pool, 104), rd(&e.svm, &e.pool, 112));
    let burn = bal(&e.svm, &a_lp) / 2;
    let exp_a = (burn as u128 * ra as u128 / lp_sup as u128) as u64;
    let exp_b = (burn as u128 * rb as u128 / lp_sup as u128) as u64;
    let before_a = bal(&e.svm, &a_usdc);
    let accs = liq_accounts(&e, &alice.pubkey(), a_usdc, a_brs, a_lp);
    let m_rem = send(&mut e.svm, &e.payer, &[&alice], Instruction { program_id: e.prog, accounts: accs, data: ix_data(3, &[burn, exp_a, exp_b]) })
        .expect("RemoveLiquidity");
    check!(bal(&e.svm, &a_usdc) - before_a == exp_a,
        format!("Alice saca metade do LP: recebe {:.2} USDC (já com a parte das taxas) — {} CUs", exp_a as f64 / 1e6, m_rem.compute_units_consumed));

    // reservas batem com os saldos reais dos vaults
    check!(rd(&e.svm, &e.pool, 104) == bal(&e.svm, &e.vault_a) && rd(&e.svm, &e.pool, 112) == bal(&e.svm, &e.vault_b),
        "reservas registradas == saldos reais dos vaults");
}

// ───────────────────────────────── STAKE ─────────────────────────────────

fn test_stake(label: &str, tok: Address) {
    println!("\n== Stake {label} ==");
    let so = load_so("nora_stake.so");
    let mut svm = LiteSVM::new();
    let admin = Keypair::new();
    let prog = Address::new_unique();
    svm.add_program(prog, &so).unwrap();
    svm.airdrop(&admin.pubkey(), 50_000_000_000).unwrap();
    let t0: i64 = 1_800_000_000;
    set_time(&mut svm, t0);

    let mint = create_mint(&mut svm, &admin, tok, admin.pubkey(), 6);
    let pool_kp = Keypair::new();
    let pool = pool_kp.pubkey();
    svm.set_account(pool, Account { lamports: 10_000_000, data: vec![0; 208], owner: prog, ..Default::default() }).unwrap();
    let (pda, bump) = Address::find_program_address(&[b"stak", pool.as_ref()], &prog);
    let stake_v = create_ta(&mut svm, &admin, tok, mint, pda);
    let reward_v = create_ta(&mut svm, &admin, tok, mint, pda);
    let admin_ta = create_ta(&mut svm, &admin, tok, mint, admin.pubkey());
    mint_to(&mut svm, &admin, tok, mint, admin_ta, 10_000 * USDC);

    let mut init = vec![0u8, bump];
    init.extend_from_slice(&(1 * USDC).to_le_bytes()); // minStake = 1 token
    send(&mut svm, &admin, &[&pool_kp], Instruction {
        program_id: prog,
        accounts: vec![
            AccountMeta::new(admin.pubkey(), true), AccountMeta::new(pool, true), AccountMeta::new_readonly(pda, false),
            AccountMeta::new_readonly(mint, false), AccountMeta::new(stake_v, false), AccountMeta::new(reward_v, false),
            AccountMeta::new_readonly(tok, false),
        ],
        data: init,
    }).expect("stake InitPool");
    check!(true, "InitPool (vaults provados on-chain como do PDA)");

    let fund = |svm: &mut LiteSVM, admin: &Keypair, amount: u64, dur: u64| {
        send(svm, admin, &[], Instruction {
            program_id: prog,
            accounts: vec![
                AccountMeta::new(admin.pubkey(), true), AccountMeta::new(pool, false), AccountMeta::new_readonly(mint, false),
                AccountMeta::new(admin_ta, false), AccountMeta::new(reward_v, false), AccountMeta::new_readonly(tok, false),
            ],
            data: ix_data(1, &[amount, dur]),
        })
    };

    // Usuários
    let mk_user = |svm: &mut LiteSVM, admin: &Keypair, amt: u64| -> (Keypair, Keypair, Address) {
        let u = Keypair::new();
        svm.airdrop(&u.pubkey(), 1_000_000_000).unwrap();
        let ta = create_ta(svm, admin, tok, mint, u.pubkey());
        mint_to(svm, admin, tok, mint, ta, amt);
        let pos = Keypair::new();
        svm.set_account(pos.pubkey(), Account { lamports: 10_000_000, data: vec![0; 96], owner: prog, ..Default::default() }).unwrap();
        send(svm, admin, &[&u, &pos], Instruction {
            program_id: prog,
            accounts: vec![AccountMeta::new_readonly(u.pubkey(), true), AccountMeta::new(pos.pubkey(), true), AccountMeta::new_readonly(pool, false)],
            data: vec![2u8],
        }).expect("InitPosition");
        (u, pos, ta)
    };
    let stake_ix = |u: &Address, pos: &Address, ta: Address, amt: u64| Instruction {
        program_id: prog,
        accounts: vec![
            AccountMeta::new_readonly(*u, true), AccountMeta::new(pool, false), AccountMeta::new(*pos, false),
            AccountMeta::new_readonly(mint, false), AccountMeta::new(ta, false), AccountMeta::new(stake_v, false),
            AccountMeta::new_readonly(tok, false),
        ],
        data: ix_data(3, &[amt]),
    };
    let unstake_ix = |u: &Address, pos: &Address, ta: Address, amt: u64| Instruction {
        program_id: prog,
        accounts: vec![
            AccountMeta::new_readonly(*u, true), AccountMeta::new(pool, false), AccountMeta::new(*pos, false),
            AccountMeta::new_readonly(pda, false), AccountMeta::new_readonly(mint, false), AccountMeta::new(stake_v, false),
            AccountMeta::new(ta, false), AccountMeta::new_readonly(tok, false),
        ],
        data: ix_data(4, &[amt]),
    };
    let claim_ix = |u: &Address, pos: &Address, ta: Address| Instruction {
        program_id: prog,
        accounts: vec![
            AccountMeta::new_readonly(*u, true), AccountMeta::new(pool, false), AccountMeta::new(*pos, false),
            AccountMeta::new_readonly(pda, false), AccountMeta::new_readonly(mint, false), AccountMeta::new(reward_v, false),
            AccountMeta::new(ta, false), AccountMeta::new_readonly(tok, false),
        ],
        data: vec![5u8],
    };
    let recover_ix = |a: &Address| Instruction {
        program_id: prog,
        accounts: vec![
            AccountMeta::new_readonly(*a, true), AccountMeta::new(pool, false), AccountMeta::new_readonly(pda, false),
            AccountMeta::new_readonly(mint, false), AccountMeta::new(reward_v, false), AccountMeta::new(admin_ta, false),
            AccountMeta::new_readonly(tok, false),
        ],
        data: vec![6u8],
    };

    let (u1, p1, t1) = mk_user(&mut svm, &admin, 1_000 * USDC);
    let (u2, p2, t2) = mk_user(&mut svm, &admin, 1_000 * USDC);

    // Fundo: 1.000 tokens em 1.000 s → 1 token/s
    let m_fund = fund(&mut svm, &admin, 1_000 * USDC, 1_000).expect("Fund");
    check!(rd(&svm, &pool, 152) == 1 * USDC * 1_000_000_000, format!("Fund 1.000 em 1.000 s → taxa 1/s — {} CUs", m_fund.compute_units_consumed));
    // Não-admin não pode financiar
    let r = fund(&mut svm, &u1, 1 * USDC, 10);
    check!(r.is_err(), "rejeita Fund de quem não é admin");

    // t0+100: ninguém em stake (esses 100 tokens ficam não-acumulados → recuperáveis)
    set_time(&mut svm, t0 + 100);
    let m_st = send(&mut svm, &admin, &[&u1], stake_ix(&u1.pubkey(), &p1.pubkey(), t1, 100 * USDC)).expect("stake u1");
    check!(true, format!("User1 faz stake de 100 em t+100 — {} CUs", m_st.compute_units_consumed));

    set_time(&mut svm, t0 + 400);
    send(&mut svm, &admin, &[&u2], stake_ix(&u2.pubkey(), &p2.pubkey(), t2, 300 * USDC)).expect("stake u2");
    check!(true, "User2 faz stake de 300 em t+400");

    // Ataques
    let r = send(&mut svm, &admin, &[&u2], unstake_ix(&u2.pubkey(), &p1.pubkey(), t2, 100 * USDC));
    check!(r.is_err(), "User2 NÃO consegue sacar da posição do User1");
    let r = send(&mut svm, &admin, &[&u2], claim_ix(&u2.pubkey(), &p1.pubkey(), t2));
    check!(r.is_err(), "User2 NÃO consegue resgatar a recompensa do User1");
    let r = send(&mut svm, &admin, &[&u1], unstake_ix(&u1.pubkey(), &p1.pubkey(), t1, 101 * USDC));
    check!(r.is_err(), "User1 NÃO consegue sacar mais do que colocou");
    let r = send(&mut svm, &admin, &[], recover_ix(&admin.pubkey()));
    check!(r.is_err(), "admin NÃO recupera fundo antes do fim do período");

    // Fim do período (t0+1000) e depois
    set_time(&mut svm, t0 + 2_000);
    let b1 = bal(&svm, &t1);
    let m_cl = send(&mut svm, &admin, &[&u1], claim_ix(&u1.pubkey(), &p1.pubkey(), t1)).expect("claim u1");
    let got1 = bal(&svm, &t1) - b1;
    let b2 = bal(&svm, &t2);
    send(&mut svm, &admin, &[&u2], claim_ix(&u2.pubkey(), &p2.pubkey(), t2)).expect("claim u2");
    let got2 = bal(&svm, &t2) - b2;
    // Esperado: u1 = 300 (sozinho de 100..400) + 600·100/400 = 450 ; u2 = 600·300/400 = 450
    check!(got1.abs_diff(450 * USDC) <= 1 && got2.abs_diff(450 * USDC) <= 1,
        format!("recompensas: User1 = {:.6}, User2 = {:.6} (esperado 450 cada) — claim {} CUs",
            got1 as f64 / 1e6, got2 as f64 / 1e6, m_cl.compute_units_consumed));
    check!(got1 + got2 <= 900 * USDC, "soma paga ≤ acumulado (accrual_never_overpays na prática)");

    let r = send(&mut svm, &admin, &[&u1], claim_ix(&u1.pubkey(), &p1.pubkey(), t1));
    check!(r.is_err(), "claim repetido não paga de novo");

    // Admin recupera só os 100 não acumulados (período sem stakers)
    let ba = bal(&svm, &admin_ta);
    send(&mut svm, &admin, &[], recover_ix(&admin.pubkey())).expect("recover");
    let rec = bal(&svm, &admin_ta) - ba;
    check!(rec == 100 * USDC, format!("admin recupera exatamente {:.0} (o que nunca foi prometido)", rec as f64 / 1e6));
    let r = send(&mut svm, &u1, &[], recover_ix(&u1.pubkey()));
    check!(r.is_err(), "não-admin não chama Recover");

    // Saque total do principal
    send(&mut svm, &admin, &[&u1], unstake_ix(&u1.pubkey(), &p1.pubkey(), t1, 100 * USDC)).expect("unstake u1");
    send(&mut svm, &admin, &[&u2], unstake_ix(&u2.pubkey(), &p2.pubkey(), t2, 300 * USDC)).expect("unstake u2");
    check!(bal(&svm, &stake_v) == 0 && bal(&svm, &t1) == 1_000 * USDC + got1 && bal(&svm, &t2) == 1_000 * USDC + got2,
        "todo o principal devolvido; vault de stake zerado");
    check!(bal(&svm, &reward_v) <= 2, format!("sobra no vault de recompensa só poeira de arredondamento ({} unid.)", bal(&svm, &reward_v)));
}

// ─────────────── Prova do bug no exemplo original (Examples.Amm) ───────────────

fn test_original_amm_bug() {
    println!("\n== Exemplo original do lean-svm (Examples.Amm) ==");
    let so = std::fs::read(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../ext/lean-svm/build/amm.so")).expect("amm.so original");
    let mut svm = LiteSVM::new();
    let payer = Keypair::new();
    let prog = Address::new_unique();
    svm.add_program(prog, &so).unwrap();
    svm.airdrop(&payer.pubkey(), 10_000_000_000).unwrap();
    let pool = Address::new_unique();
    let (pda, bump) = Address::find_program_address(&[b"pool", pool.as_ref()], &prog);
    svm.set_account(pool, Account { lamports: 10_000_000, data: vec![0; 120], owner: prog, ..Default::default() }).unwrap();
    let ma = create_mint(&mut svm, &payer, TOKEN, payer.pubkey(), 6);
    let mb = create_mint(&mut svm, &payer, TOKEN22, payer.pubkey(), 6);
    let va = create_ta(&mut svm, &payer, TOKEN, ma, pda);
    let vb = create_ta(&mut svm, &payer, TOKEN22, mb, pda);
    let mut d = vec![0u8, bump, 6, 6];
    d.extend_from_slice(&30u16.to_le_bytes());
    send(&mut svm, &payer, &[], Instruction { program_id: prog, accounts: vec![AccountMeta::new(pool, false), AccountMeta::new_readonly(va, false), AccountMeta::new_readonly(vb, false)], data: d }).unwrap();
    // vítima deposita
    let victim = Keypair::new();
    let (xa, xb) = (create_ta(&mut svm, &payer, TOKEN, ma, victim.pubkey()), create_ta(&mut svm, &payer, TOKEN22, mb, victim.pubkey()));
    mint_to(&mut svm, &payer, TOKEN, ma, xa, 1_000_000);
    mint_to(&mut svm, &payer, TOKEN22, mb, xb, 1_000_000);
    let acc = |u: Address, ua: Address, ub: Address, with_pda: bool| {
        let mut v = vec![AccountMeta::new_readonly(u, true), AccountMeta::new(pool, false)];
        if with_pda { v.push(AccountMeta::new_readonly(pda, false)); }
        v.extend([AccountMeta::new_readonly(ma, false), AccountMeta::new_readonly(mb, false), AccountMeta::new(va, false),
            AccountMeta::new(vb, false), AccountMeta::new(ua, false), AccountMeta::new(ub, false),
            AccountMeta::new_readonly(TOKEN, false), AccountMeta::new_readonly(TOKEN22, false)]);
        v
    };
    send(&mut svm, &payer, &[&victim], Instruction { program_id: prog, accounts: acc(victim.pubkey(), xa, xb, false), data: ix_data(1, &[1_000_000, 1_000_000, 0]) }).unwrap();
    // atacante sem nenhum LP saca tudo menos 1 unidade de LP
    let thief = Keypair::new();
    let (ta, tb) = (create_ta(&mut svm, &payer, TOKEN, ma, thief.pubkey()), create_ta(&mut svm, &payer, TOKEN22, mb, thief.pubkey()));
    let r = send(&mut svm, &payer, &[&thief], Instruction { program_id: prog, accounts: acc(thief.pubkey(), ta, tb, true), data: ix_data(3, &[999_999, 0, 0]) });
    println!("  [!!] atacante sem LP chamou RemoveLiquidity: {} — levou {} A + {} B da vítima",
        if r.is_ok() { "SUCESSO" } else { "falhou" }, bal(&svm, &ta), bal(&svm, &tb));
}

fn main() {
    test_pool();
    test_stake("USDC (SPL Token)", TOKEN);
    test_stake("BRS (Token-2022)", TOKEN22);
    test_original_amm_bug();
    println!("\nTodos os testes passaram.");
}
