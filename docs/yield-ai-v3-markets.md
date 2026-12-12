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
| Kamino `withdraw_from_available` | то же | 14 проверяемых, у ktx API сейчас 18 | 0 | 1 | 5 | 7 | текущий `yie1`; лишние аккаунты — хвост, проверка `len > 14` |
| Kamino `withdraw` (с reserve) | то же | 25 | 0 | 1 | 5 | 7 | текущий `yie1` |
| Jupiter Earn `deposit` | `jup3YeL8QhtSx1e253b2FDvsMNC87fDrgQZivbrndc9` | 17 | 0 | 5 (`lending`) | 1 | 2 | IDL 0.1.9 и mainnet `4QgkAVL1…` совпали |
| Jupiter Earn `redeem` | то же | 18 | 0 | 4 (`lending`) | 2 | 1 | mainnet `VyzuuCtow…`, слот 480171668, 2026-12-11 10:38:41 UTC. Дискриминатор `[184, 12, 86, 149, 70, 196, 97, 225]` |

Jupiter: Safe — PDA с данными, он не может платить за создание ATA, поэтому клиент создаёт ATA
fToken заранее (idempotent ATA, платит владелец или executor).

Проверенные индексы deposit и redeem (подписант, `lending`, ATA актива, ATA квитанции) совпали
с кодом. Дискриминатор `withdraw` из документации Jupiter (`[183, 18, 70, 156, 148, 109, 161, 34]`,
транзакция `3UXrHiKQ…`) — другая инструкция, код её не вызывает.

Расхождение, которое клиент не должен копировать из IDL 0.1.9: в живом redeem индекс 11 — это
программа ликвидности `jupeiUmn818Jg1ekPURTpr4mFo29p46vygyykFJ3wZC` (она же на индексе 13),
индекс 12 — аккаунт ликвидности `7s1da8DduuBFqGra5bJBjpnvL5E9mGzCuMk1Qkh4or2Z`. В IDL на индексе 11
стоит `claim_account`. Программа этот индекс не читает, но Jupiter живой список из IDL отвергнет.
В `withdraw` (другая инструкция) `claim_account` на индексе 11 действительно есть
(`HN1r4VfkDn53xQQfeGDYrNuDKFdemAhZsHYRwBrFhsW`).

Рынок Jupiter Earn USDC, который регистрировать: `lending`
`2vVYHYM8VYnvZqQWpTJSj8o8DBf1wM8pVs3bsTgYZiqJ`, fToken
`9BEcn9aPEmhSPbPQeFGjidRiEKki46fVQDyPpSQXPA2D`, lending admin
`5nmGjA4s7ATzpBQXC5RNceRpaJ7pYw2wKsNBWyuSAZV6`.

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
   перенос старых Safe; владелец подписывает на главной yieldai.app (`web/`) и в мобильном
   приложении. Отдельный клиент `/agent` не делаем (решение 2026-12-12). Потолки TVL;
   upgrade authority в Squads; verifiable build.
2. **Январь, агент:** executor перекладывает между рынками владельца в пределах `SafeBook` и
   `ExecutorLimits`; советник предлагает ребаланс.
3. **Exponent:** PT разных рынков через реестр — инструмент фиксированной ставки и срока.
4. **Пулы:** LP внутри Safe по образцу Hyperion на Aptos (список пулов от админа, мета позиции,
   минимальный номинал, ценовой коридор для агента); программа `orca-lp` сейчас отдельная.

## Предложение рынков (не решение, не зарегистрировано)

Снимок API Kamino `GET /kvaults/{vault}/metrics` и страниц Jupiter, 2026-12-11. APY Jupiter — с
сайтов, не с чейна. Мгновенный вывод kVault — поле `tokensAvailable`. У Private Credit оно
`0.000001` USDC: выход только через reserve, это уже проверено выводом 2026-12-04.

| Рынок | Зачем | APY | Вывод | Потолок TVL / Safe, USDC |
|---|---|---|---|---|
| kVault `91b1opzHNUQobfLZxGMNYT5qDRKoqV8FdsdQBmH4wBxy` Private Credit | обязателен: это legacy-маршрут, без него `migrate_kamino_route` не на что переносить | spot 7.77%, 7d 7.62%, 30d 7.58%. AUM ~$7.36M | мгновенно нет, только reserve | 50 000 / 5 000 на новые входы. Перенос потолок не проверяет |
| kVault `HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E` Steakhouse USDC, shares `7D8C5pDFxug58L9zkwK7bCiDg4kD4AygzbcZUmf5usHS` | второй kVault: лучшая мгновенная ликвидность среди крупных USDC | spot 9.57% — всплеск (24h 13.81%). Цитировать 7d 3.82% и 30d 3.64%. AUM ~$12.57M. `depositCap` в API равен 0, это не проверенный жёсткий ноль | ~99 299 USDC сразу | 25 000 / 2 500, ниже мгновенной ликвидности |
| Jupiter Earn USDC, `lending` `2vVYHY…` | глубокий выход, не доходность | страницы 2026-12-11: supply ~3.31–3.94%, 30d ~4.1%. TVL порядка $420–450M | снимаемо порядка $100M | 50 000 / 5 000 |

Не брать в первый набор: RWA `DWSXb18x…` (~$19.7M) и Institutional `B5pjfZAi…` (~$31.3M) — мгновенный
остаток как у Private Credit, 1 raw unit. Allez `A1USdzqD…` 30d 6.46%, но мгновенно только ~2 962 USDC.

Потолок Private Credit 50 000 — заглушка, пока не посчитаны существующие Safe. Перенос FuDCEZ идёт
с principal 0 (Kamino уже выведен 2026-12-04). Exponent на этом Safe не трогаем и Safe не закрываем.

## Форк-тест, 2026-12-11

Surfpool 1.10.0, локально, mainnet-аккаунты. Программа записана поверх `yie1` через
`surfnet_writeProgram`: ELF 886 816 байт, programdata 886 861. Ключ `8xwj…` не использовался:
админ в клоне Config подменён локальным ключом. На mainnet ничего не отправлено.

Прошло: регистрация трёх рынков; `migrate_kamino_route` для FuDCEZ (principal 0, метка встала,
старый principal обнулён); депозит и вывод 1 USDC в Private Credit, Steakhouse и Jupiter Earn USDC;
отказы `MarketMismatch`, `SafeCapExceeded`, `MarketCapExceeded`, `ExecutorMarketNotAllowed`,
`LegacyRouteMigrated`.

Ограничение: вывод Private Credit шёл через `withdraw_from_available` (18 аккаунтов) сразу после
депозита, то есть из только что внесённой наличности. Полный reserve-вывод на 25 аккаунтов этот
прогон не вызывал. У Steakhouse мгновенная ликвидность есть, у Jupiter вывод прошёл `redeem`.

Круг на 1 USDC вернул чуть меньше из-за округления доли: Private Credit 30_000_000 → 29_998_995,
Steakhouse дальше → 29_997_992, Jupiter 29_997_992 → 29_997_990. Комиссия с прибыли не взялась:
прибыли не было.

Jupiter на форке сначала упал в `LibraryMathError` ликвидности: часы Surfpool отставали от
`last_update` склонированного резерва. `surfnet_timeTravel` принимает миллисекунды. На mainnet часы
живые, это не баг программы.

## Открыто

- Выбор трёх рынков и потолков выше — за Сергеем. В реестр mainnet ничего не записано.
- Клиенты главной yieldai.app (`web/`) и mobile ещё на старых `kamino_*`. Отдельный `/agent` вне скоупа.
- Аудита нет (решение 2026-12-11): компенсируем потолками, Squads и verifiable build.
- Число и балансы существующих Safe для переноса не проверены. От этого зависит потолок Private Credit.
- Перед апгрейдом: `solana program extend` примерно на 190 КБ (на mainnet выделено 697 200). Не сделано.
