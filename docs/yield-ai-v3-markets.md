# Yield AI v3 — рынки, позиции и выбор vault на Solana

Статус: дизайн и первый код в ветке `feat/markets-registry` (2026-12-11). Не задеплоено.

## Зачем

Сейчас `yie1` знает один kVault Kamino (`KAMINO_USDC_KVAULT = 91b1…`) и один рынок Exponent
(ONyc 10JAN27). Новый vault = новая константа, новый маршрут в `allocation_bps[8]` и новые байты в
677-байтном Safe. Это не масштабируется.

Цель первого релиза (декабрь 2026): владелец выбирает, в какие vault класть USDC — несколько
kVault Kamino и Jupiter Lend Earn, — а агент потом ребалансирует только внутри выбранного
владельцем набора и лимитов. Дальше: Exponent как инструмент фиксированной ставки, затем пулы.

## Что берём с Aptos и что нет

| Aptos (`yield-ai-agent-smart`) | Solana v3 |
|---|---|
| Админские списки адаптеров и пулов (`set_adapter_status`, `set_hyperion_pool`, `set_thala_lp_pool`) | `Market` PDA на каждый разрешённый рынок, создаёт админ |
| LP-позиции в отдельных ресурсах (`VaultHyperionLp`), не внутри `VaultPosition` | `Position` PDA на пару Safe × рынок |
| `VaultPolicy`: executor, max_per_tx, max_daily, пауза | остаётся `ExecutorLimits` (на действие, скользящие 24 ч, потолок principal) + набор рынков владельца в `SafeBook` |
| Echelon: `market_obj` присылает вызывающий, ончейн-списка нет | **не повторяем**: рынок только из реестра |

## Аккаунты

Адрес Safe не меняется: `["vault", owner]`, 677 байт. Новые аккаунты лежат рядом.

| Аккаунт | Seeds | Кто создаёт | Что хранит |
|---|---|---|---|
| `Market` | `["market", market_address]` | админ (`register_market`) | вид протокола, адрес рынка, mint актива (USDC), mint квитанции и её token program, статус `Active` / `WithdrawOnly`, флаг «агенту можно», потолок TVL рынка, потолок позиции на один Safe, текущий principal рынка, legacy-маршрут |
| `ReceiptMint` | `["receipt", receipt_mint]` | админ, вместе с `Market` | ссылка на рынок. По существованию этого PDA `withdraw` / `withdraw_spl` узнают, что mint — квитанция |
| `Position` | `["position", safe, market_address]` | первый `lend_deposit` или `migrate_kamino_route` | principal, fee lock (та же математика `exit_fee`), время открытия и обновления |
| `SafeBook` | `["book", safe]` | первый `lend_deposit` или `set_executor_markets` | общий principal всех позиций, число открытых позиций, рынки, разрешённые агенту владельцем, и максимальная доля на каждый (bps) |

Квитанции (shares kVault, fToken Jupiter) лежат в каноническом ATA Safe:
`ATA(safe, receipt_mint, receipt_token_program)`.

## Инструкции

Админ (подпись `config.admin`):

- `register_market(kind, executor_allowed, tvl_cap, safe_cap, legacy_route)` — создаёт `Market` и `ReceiptMint`.
- `set_market(status, executor_allowed, tvl_cap, safe_cap)` — включить, выключить на вход (вывод остаётся), поменять потолки.

Владелец:

- `set_executor_markets(Vec<{market, max_bps}>)` — какие рынки и какая доля доступны агенту. Пустой список = агенту ничего.
- `migrate_kamino_route()` — переносит `route_principal[0]` и fee lock старого маршрута Kamino в `Position` один к одному и ставит в хвост Safe метку «перенесено». После неё старые `kamino_deposit` / `kamino_withdraw` отказывают, чтобы учёт не вёлся в двух местах.

Владелец или агент:

- `lend_deposit(amount)` — USDC из Safe в рынок.
- `lend_withdraw(receipt_amount, full, min_out)` — квитанции обратно в USDC, комиссия с прибыли в казначейство.

`remaining_accounts` = `[программа протокола, ...аккаунты инструкции протокола в порядке IDL, ...хвост протокола]`, у агента последним идёт PDA `executor_limits` (как в текущем `kamino_deposit`).

### Что проверяет программа

- Программа протокола и адрес рынка — из `Market`, не от клиента.
- «Пользователь» в инструкции протокола — сам Safe; ATA актива и ATA квитанции принадлежат Safe, mint'ы совпадают с `Market`, ATA квитанции — канонический.
- Суммы — по фактическому изменению балансов Safe до и после CPI, не по аргументам.
- Вход: рынок `Active`; principal рынка ≤ `tvl_cap`; principal позиции ≤ `safe_cap` — **для всех, включая владельца**, пока нет аудита.
- Агент: подписант в реестре executor, рынок с флагом агента, рынок в наборе владельца, доля рынка ≤ `max_bps` от (principal всех позиций + legacy-маршрутов + свободный USDC), плюс текущие `ExecutorLimits` (на действие, 24 ч, потолок principal — теперь по сумме всех позиций). На выходе агент обязан задать `min_out > 0`.
- Выход: сожжено ровно `receipt_amount` (для kVault допускается `u64::MAX` = всё), USDC получено ≥ `min_out`, комиссия считается `exit_fee` по позиции и идёт на ATA казначейства из `Config`.

### Раскладки протоколов (индексы внутри инструкции протокола)

| | Программа | Аккаунтов | подписант | рынок | ATA актива | ATA квитанции | Источник |
|---|---|---:|---:|---:|---:|---:|---|
| Kamino kVault `deposit` | `KvauGMspG5k6rtzrqqn7WNn3oZdyKqLKwK2XWQ8FLjd` | 13 + reserves | 0 | 1 | 6 | 7 | текущий `yie1`, в проде |
| Kamino `withdraw_from_available` | то же | 14 | 0 | 1 | 5 | 7 | текущий `yie1` |
| Kamino `withdraw` (с reserve) | то же | 25 | 0 | 1 | 5 | 7 | текущий `yie1` |
| Jupiter Earn `deposit` | `jup3YeL8QhtSx1e253b2FDvsMNC87fDrgQZivbrndc9` | 17 | 0 | 5 (`lending`) | 1 | 2 | IDL из `@jup-ag/lend` 0.1.9 |
| Jupiter Earn `redeem` | то же | 18 | 0 | 4 (`lending`) | 2 | 1 | IDL из `@jup-ag/lend` 0.1.9 |

Jupiter: Safe — PDA с данными, он не может платить за создание ATA, поэтому клиент создаёт ATA
fToken заранее (idempotent ATA, платит владелец или executor).

## Что меняется в старом поведении

- `execute_swap_cpi` и `execute_protocol_cpi` остаются (только владелец, как сейчас); программа
  Jupiter Earn добавлена в запрещённые для них вместе с Kamino kVault. Не выключены целиком: ранние
  версии веба вели через них ручные позиции Jupiter borrow, и выключение могло бы запереть такие
  Safe. **Открытый пробел:** владелец может провести квитанцию нового рынка через разрешённую им
  программу (например, своп) мимо учёта комиссии. Это потеря выручки, не средств пользователя.
  Закрыть: типизированный своп, затем выключить общий CPI.
- `withdraw` и `withdraw_spl` для mint, отличного от USDC, требуют последним дополнительным аккаунтом
  PDA `["receipt", mint]` и проверяют, что он пуст (mint — не квитанция). USDC — без изменений, старые
  клиенты для USDC продолжают работать.
- Старые `kamino_deposit` / `kamino_withdraw` работают до `migrate_kamino_route` этого Safe и
  отказывают после.
- Старый `kamino_deposit` — только владелец. Агент кладёт деньги только через `lend_deposit`: иначе
  потолок principal агента считался бы без новых позиций. Сервис агента сейчас не запущен, так что
  это ничего не ломает. Выход агента через старый `kamino_withdraw` остаётся.
- Exponent (ONyc) не трогаем.

## Этапы

1. **Декабрь, релиз:** реестр + позиции + `SafeBook`; 2–3 USDC kVault Kamino и Jupiter Earn USDC;
   перенос старых Safe; владелец подписывает в вебе, мобильном приложении и `/agent`; потолки TVL;
   upgrade authority в Squads; verifiable build.
2. **Январь, агент:** executor перекладывает между рынками владельца в пределах `SafeBook` и
   `ExecutorLimits`; советник предлагает ребаланс.
3. **Exponent:** PT разных рынков через реестр — инструмент фиксированной ставки и срока.
4. **Пулы:** LP внутри Safe по образцу Hyperion на Aptos (список пулов от админа, мета позиции,
   минимальный номинал, ценовой коридор для агента); программа `orca-lp` сейчас отдельная.

## Открыто

- Какие kVault регистрируем (APY, ликвидность вывода, курирование) и потолки.
- Раскладка Jupiter взята из типов SDK, не из транзакции на mainnet: проверить на Surfpool с
  mainnet-аккаунтами до релиза.
- Аудита нет (решение 2026-12-11): компенсируем потолками, Squads и verifiable build.
- Число и балансы существующих Safe для переноса не проверены.
