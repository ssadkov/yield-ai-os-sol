# yie1 v3 — апгрейд прода (подготовлено 2026-12-13)

Решение Сергея 2026-12-13: сразу апгрейд прода, без тестовой копии. Squads и verifiable build — после.
Команды запускает Сергей в WSL (`wsl -d Ubuntu`) своим ключом `~/.config/solana/id.json` (`8xwj…`).
Агент ключ не загружал и ничего на mainnet не отправлял.

## Бинарник

- `out-release/yield_vault.so`, 887 584 байт, SHA-256
  `9b55166c709a1399d3cc23a83d2c7ce28ede81cc3af2b90beaf2655cad27e816`.
- Собран `cargo build-sbf` из коммита `d6cba2e` (в рабочей копии после него только комментарии).
- Форк Surfpool 2026-12-13 на этом бинарнике: `ALL PASS` (три рынка, перенос FuDCEZ, вход/выход по
  1 USDC во всех трёх, пять отказов).
- Не проверено на форке: полный выход Private Credit через reserve (25 аккаунтов); `withdraw_spl`
  токена не USDC с доказательством квитанции.
- Откат: WSL `/home/sergei/.local/share/yield-ai/rollback/yie1-before-hardening.so`.

## Деньги (mainnet, 2026-12-13)

Баланс `8xwj…` 3,60 SOL. Extend на 200 000 байт — рента 0,51 SOL (навсегда). Буфер деплоя — 2,29 SOL,
возвращается после апгрейда. Плюс комиссии. Хватает с запасом ~0,7 SOL.

## Команды

```bash
export PATH=$HOME/.local/share/solana/install/active_release/bin:$PATH
RPC=https://api.mainnet-beta.solana.com   # или свой RPC
SO=/mnt/c/work/yield-ai-os-sol/.worktrees/markets-registry/out-release/yield_vault.so
sha256sum $SO   # должно быть 9b55166c…e816

# 1. Место под программу: 697 200 → 897 200 байт
solana program extend yie1Jjq6y3rjsiGkgMYnwTveSgpSrSh4n41JHRNyBih 200000 --url $RPC

# 2. Апгрейд (НЕ anchor deploy: в target/deploy лежит случайный ключ, он создал бы новую программу)
solana program deploy $SO --program-id yie1Jjq6y3rjsiGkgMYnwTveSgpSrSh4n41JHRNyBih \
  --url $RPC --with-compute-unit-price 100000 --max-sign-attempts 50
# если оборвётся: solana program show --buffers --url $RPC, затем повторить или закрыть буфер

# 3. Проверка байтов
solana program dump yie1Jjq6y3rjsiGkgMYnwTveSgpSrSh4n41JHRNyBih /tmp/live.so --url $RPC
head -c 887584 /tmp/live.so | sha256sum   # то же 9b55166c…e816

# 4. Три рынка: сначала симуляция, потом --send
cd /mnt/c/work/yield-ai-os-sol/.worktrees/markets-registry
SOLANA_RPC=$RPC NODE_PATH=/tmp/markets-fork/node_modules node scripts/markets-register-mainnet.cjs ~/.config/solana/id.json
SOLANA_RPC=$RPC NODE_PATH=/tmp/markets-fork/node_modules node scripts/markets-register-mainnet.cjs ~/.config/solana/id.json --send
```

## Что меняется для живых пользователей сразу после шага 2

- Вывод из Safe токена не в USDC (`withdraw_spl`) требует PDA квитанции последним аккаунтом. Правка
  веба в `web/src/lib/vault.ts` (обратно совместима со старой программой) должна быть на проде до
  или сразу после апгрейда, иначе такой вывод в вебе падает с `ReceiptProofMissing`.
- `kamino_deposit` — только владелец (агент сейчас не запущен).
- USDC-депозит и вывод, Exponent, старый `kamino_withdraw` — без изменений.
- `lend_*` недоступны, пока не выполнен шаг 4; клиенты на `lend_*` ещё не написаны.
