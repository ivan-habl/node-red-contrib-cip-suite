# План исправления PCCC-стека (1770-RM516 & CIP Execute PCCC 0x4B)

## 1. Контекст и корневая причина

Живой tcpdump обмена с Allen-Bradley SLC 5/05 (`docs/tcp_dump.md`) выявил 3 протокольных бага, которые маскировали друг друга при тестировании только на встроенном `simulator/server.js` (симулятор воспроизводил те же 3 ошибки):

1. **Баг №1 — Неверные коды типов файлов (`PCCCFileType`)**:
   - В `src/types.ts` коды `S..F` сдвинуты на `+1` (`N=0x8A`, `F=0x8B` вместо `N=0x89`, `F=0x8A`), а `O`/`I` заданы как зарезервированные `0x82`/`0x83` вместо `0x8B`/`0x8C`. `MSD=0x8C` занимает код `INPUT` и нигде не используется.
   - В `simulator/server.js` (`handlePCCCRead` / `handlePCCCWrite`) зашита та же ошибочная карта `typeMap` с опасным fallback `|| "N"` и проверка Float `fileType === 0x8b`.
2. **Баг №2 — Неверное кодирование 3-адресных полей в `FNC=0xA2` (Read) и `FNC=0xAA` (Write)**:
   - По 1770-RM516 (глава 7) поля `FileNumber`, `ElementNumber` и `SubElement` кодируются переменной длиной: **1 байт** при значении `0..254` (`< 0xFF`) и **3 байта** `[0xFF, low, high]` (`uint16LE`) при `255..65535` (`>= 0xFF`).
   - `buildPCCCReadCommand` и `buildPCCCWriteCommand` в `src/pccc-utils.ts` всегда формируют 7-байтный заголовок с 16-битными `elementNumber` и `subElement` (и обрезают `fileNumber & 0xff`), отправляя 2 лишних байта и вызывая на реальном SLC 5/05 ответ `STS=0x10` ("Illegal command or format").
   - Ту же 7-байтную раскладку ожидают `simulator/server.js` и мок `encodeCannedResponse` в `test/cip-pccc-read.test.ts`.
3. **Баг №3 — Смещение на +1 байт при разборе Requestor ID в ответе Execute PCCC (`0x4B` / `0xCB`)**:
   - По спецификации CIP PCCC Object (Class `0x67`, Service `0x4B`, Rockwell `CIPandPCCC_v1_1` Table 6) байт `Length` в Requestor ID **включает сам себя** (`07 01 00 78 56 34 12` = 7 байт целиком).
   - `src/cip-pccc-endpoint.ts` вычисляет `pcccOffset = 1 + reqIdLen` вместо `reqIdLen` **в двух местах** (`generalStatus === 0` и `generalStatus !== 0`), из-за чего на 4-байтном ответе с ошибкой (`4f 10 82 00`) пакет молча отбрасывается (`length < pcccOffset + 4`), а на успешном ответе `TNS` читается со сдвигом на 1 байт → вечный таймаут.
   - `simulator/server.js` маскировал этот баг, записывая в ответ `respData[0] = 6` при фактических 7 байтах (`1 + 6`), хотя в парсере входящего запроса сам же использовал `pcccOffset = reqIdLen`.

Дополнительно в ходе аудита найден связанный дефект в `src/cip-pccc-endpoint.ts`:
- **Разбор `EXT_STS` по `pcccSts`**: строка `const hasExtSts = (pcccSts & 0x10) !== 0` (строка 327) ошибочно считает наличие `EXT_STS` при любом нечётном старшем полубайте (`0x10`, `0x30`, `0x50`, `0x70`…). По 1770-RM516 (глава 8) байт `EXT_STS` присутствует **только при `STS = 0xF0`** (`(pcccSts & 0xf0) === 0xf0`).
- **Переполнение `writeInt16LE` в `simulator/server.js`** (строка 1769): в `simulator/tags.js` для `_PCCC_B3` задано значение `0xabcd` (`43981 > 32767`), при чтении `B3:0` `writeInt16LE` выбрасывает `RangeError`.

---

## 2. Карта всех затронутых файлов и участков

| Файл | Участки | Затрагиваемые баги |
| --- | --- | --- |
| `src/types.ts` | `PCCCFileType` (строки 409–424) | Баг №1 |
| `src/pccc-utils.ts` | `buildPCCCReadCommand` (153–178), `buildPCCCWriteCommand` (184–245); добавление общих helper'ов кодирования/декодирования полей и парсинга CIP PCCC-ответа | Баг №1 (через enum), Баг №2, Баг №3 |
| `src/cip-pccc-endpoint.ts` | `_handleCIPReply`: ветка `generalStatus !== 0` (274–297), ветка `generalStatus === 0` (299–342), проверка `EXT_STS` (324–335), некорректный комментарий про FNC-эхо (338) | Баг №3 + `EXT_STS` |
| `src/cip-pccc-read.ts` | Нет захардкоженных кодов/смещений; использует `pccc-utils`. Получит корректные ошибки валидации `count`/`byteSize` через `readOne` → `doSingle`/`doBatch` | Косвенно (валидация `byteSize`) |
| `src/cip-pccc-write.ts` | Нет захардкоженных кодов/смещений; использует `PCCCFileType` и `pccc-utils` (включая `doBitWrite` RMW через `0xA2`+`0xAA`) | Косвенно (автоматически исправляется) |
| `simulator/server.js` | `handleExecutePCCC` (1690–1727), `handlePCCCRead` (1738–1775), `handlePCCCWrite` (1777–1806) | Баги №1, №2, №3 + `B3` `writeInt16LE` |
| `test/pccc-utils.test.ts` | `parsePCCCAddress`, `buildPCCCReadCommand` (130–164), `buildPCCCWriteCommand` (168–203), `buildCIPPcccMessage` (285–315) | Баги №1, №2 + новые тесты Бага №3 |
| `test/cip-pccc-read.test.ts` | `encodeCannedResponse` (30–66), строка 366 (`data.readUInt16LE(3)`), строка 475 (`Buffer.alloc(7)`) | Баг №2 |
| `nodes/*.js` | Компилируемые артефакты (`nodes/types.js`, `nodes/pccc-utils.js`, `nodes/cip-pccc-endpoint.js`, `nodes/cip-pccc-read.js`, `nodes/cip-pccc-write.js`) — отслеживаются в git | Пересборка через `npm run build` |

---

## 3. Граничные случаи по спецификации PCCC (1770-RM516) и CIP 0x4B

1. **Полная таблица `PCCCFileType` (1770-RM516, гл. 7)**:
   - `STATUS = 0x84` (`S`), `BIT = 0x85` (`B`), `TIMER = 0x86` (`T`), `COUNTER = 0x87` (`C`), `CONTROL = 0x88` (`R`), `INTEGER = 0x89` (`N`), `FLOAT = 0x8A` (`F`), `OUTPUT = 0x8B` (`O`), `INPUT = 0x8C` (`I`), `STRING = 0x8D` (`ST`), `ASCII = 0x8E` (`A`), `BCD = 0x8F` (`D`), `LONG = 0x91` (`L`).
   - Коды `0x80..0x83` зарезервированы и не должны использоваться. `MSD` удаляется из enum (не используется в кодовой базе и конфликтовал бы с `INPUT = 0x8C`).
2. **Граница расширенной адресации — ровно `255` (`0xFF`), а НЕ `256`**:
   - Значения `0..254` (`0x00..0xFE`) → 1 байт.
   - Значение `255` (`0xFF`) → **3 байта** `[0xFF, 0xFF, 0x00]`, т.к. `0xFF` — маркер расширенного поля! Это критично для SLC 5/05 (файлы `0..255` и элементы `0..255`, например `N7:255`, `N255:0`).
   - Значения `256..65535` → 3 байта `[0xFF, v & 0xFF, (v >> 8) & 0xFF]`.
   - Отрицательные, дробные или `> 65535` значения → явный `RangeError`.
   - Правило одинаково для всех трёх адресных полей: `fileNumber`, `elementNumber`, `subElement` (и в `0xA2`, и в `0xAA`).
3. **Размер блока `ByteSize` (`data[0]`)**:
   - Поле 1-байтное (`1..255`). При `elementCount < 1` или `effectiveByteCount > 255` (например, `N7:0` с `count=200` или `ST9:0` с `count=4`) сейчас происходит молчаливое обрезание по модулю 256. Нужно явно бросать `RangeError`.
   - Примечание по железу: у SLC 5/05 максимальный размер PCCC-пакета составляет 244 байта (~236–240 байт полезных данных в ответе). Кодировщик должен жёстко запрещать `> 255` (некодируемо на уровне формата); превышение MTU конкретного ПЛК контроллер вернёт через `STS`/`EXT_STS` (теперь корректно доходящий до пользователя вместо таймаута).
4. **Переменная длина `Requestor ID` в ответе CIP `0xCB`**:
   - Стандартно: 7 байт (`Length=7`, `Vendor=2`, `Serial=4`), но по `CIPandPCCC_v1_1` Table 6 может содержать опциональное поле `Other` (итого 8, 9 и более байт).
   - Формула `pcccOffset = reqIdLen` (относительно `responseData`, т.е. `dataOffset + reqIdLen` относительно `cipReply`) корректно работает для **любой** валидной длины `reqIdLen >= 1`.
   - Защита от некорректных пакетов: если `reqIdLen < 1` или `responseData.length < reqIdLen + 4`, логировать `node.warn(...)` (вместо молчаливого `return`) и не пытаться читать за границами буфера.
5. **Ошибки CIP (`generalStatus !== 0`) и расширенный CIP-статус (`addStatusSize > 0`)**:
   - Ветка `generalStatus !== 0` должна вычислять `dataOffset = 4 + addStatusSize * 2`, проверять `cipReply.length > dataOffset`, читать `reqIdLen = cipReply[dataOffset]`, валидировать `reqIdLen >= 1 && cipReply.length >= dataOffset + reqIdLen + 4` и извлекать `TNS` по смещению `dataOffset + reqIdLen + 2`. Если `TNS` не извлечён — fallback на `_rejectOldest`.
6. **PCCC `STS` и `EXT_STS` (1770-RM516, гл. 8)**:
   - `STS = 0x00` → успех, данные начинаются сразу после 4-байтного заголовка `[CMD(1), STS(1), TNS(2)]` (без FNC-эхо).
   - `STS = 0x10..0xE0` (напр., `0x10` Illegal command or format, `0x50` Addressing problem) и локальные `0x01..0x08` → **нет** байта `EXT_STS`.
   - `STS = 0xF0` (`(pcccSts & 0xf0) === 0xf0`) → 5-й байт ответа (`responseData[pcccOffset + 4]`) содержит `EXT_STS`.
   - Сохранить существующий формат текста ошибки `PCCC error: STS=0x...` (+ ` EXT_STS=0x...` при `0xF0`) и код `PCCC_ERR.STATUS`, чтобы не сломать совместимость с `Catch`-нодами и batch-режимом (per-address partial failure вместо fail-fast).

---

## 4. Архитектура исправления (пошаговые задачи)

### Шаг 1. Исправить `PCCCFileType` в `src/types.ts`
- Заменить значения enum на спецификационные 1770-RM516:
  `STATUS = 0x84`, `BIT = 0x85`, `TIMER = 0x86`, `COUNTER = 0x87`, `CONTROL = 0x88`, `INTEGER = 0x89`, `FLOAT = 0x8a`, `OUTPUT = 0x8b`, `INPUT = 0x8c`, `STRING = 0x8d`, `ASCII = 0x8e`, `BCD = 0x8f`, `LONG = 0x91`.
- Удалить неиспользуемый некорректный член `MSD = 0x8c`.

### Шаг 2. Вынести кодирование/декодирование 3-адресных полей и парсинг CIP PCCC-ответа в `src/pccc-utils.ts`
- Добавить и экспортировать чистые функции:
  - `encodePCCCAddressField(value: number, fieldName?: string): Buffer` — проверка `Number.isInteger(value) && value >= 0 && value <= 0xffff`; `< 0xff` → 1 байт, `>= 0xff` → `[0xff, low, high]`.
  - `decodePCCCAddressField(buf: Buffer, offset: number): { value: number; nextOffset: number }` — симметричный декодер (используется в unit-тестах и моках).
  - `decodePCCCThreeAddrHeader(buf: Buffer): { byteSize, fileNumber, fileType, elementNumber, subElement, headerLength }` — удобный декодер всего 3-адресного заголовка.
  - `buildPCCCThreeAddrHeader(byteCount: number, addr: PCCCAddress): Buffer` — валидация `byteCount` (`1..255`), сборка `[byteCount, encode(fileNumber), fileType, encode(elementNumber), encode(subElement)]`.
- Перевести `buildPCCCReadCommand` (плюс проверка `Number.isInteger(elementCount) && elementCount >= 1`) и `buildPCCCWriteCommand` на общий `buildPCCCThreeAddrHeader` — гарантирует полную идентичность формата для `0xA2` и `0xAA`.
- Добавить и экспортировать чистую функцию `parseCIPPcccReply(cipReply: Buffer)` (возвращающую структурированный discriminated union: `ok` с `{ tns, cmd, data }`, `pccc_error` с `{ tns, cmd, sts, extSts? }`, `cip_error` с `{ service, generalStatus, tns? }`, либо `malformed` с `{ reason }`):
  - Корректное вычисление `dataOffset = 4 + addStatusSize * 2`.
  - Корректное вычисление `pcccOffset = reqIdLen` (с проверкой `reqIdLen >= 1 && responseData.length >= reqIdLen + 4`) в обеих ветках (`generalStatus === 0` и `generalStatus !== 0`).
  - Корректная проверка `EXT_STS` только при `(pcccSts & 0xf0) === 0xf0`.

### Шаг 3. Обновить `src/cip-pccc-endpoint.ts`
- Использовать `parseCIPPcccReply` внутри `node._handleCIPReply`.
- При `malformed` логировать `node.warn(...)` с причиной (вместо молчаливого `return`).
- При `cip_error` отклонять запрос по извлечённому `tns`, иначе вызывать `_rejectOldest`, сохраняя код `PCCC_ERR.STATUS`.
- При `pccc_error` отклонять запрос по `tns` с `PCCC_ERR.STATUS` и сообщением `PCCC error: STS=0x...` (+ ` EXT_STS=0x...` при `extSts !== undefined`).
- При `ok` разрешать промис буфером `data` (убрав ошибочный комментарий про FNC-эхо).

### Шаг 4. Привести `simulator/server.js` в соответствие с 1770-RM516 и реальным SLC 5/05
- В `handleExecutePCCC`:
  - Проверять `reqIdLen >= 1 && data.length >= reqIdLen + 5`.
  - В ответе копировать Requestor ID из запроса (`data.slice(0, reqIdLen)`), так что `respData[0]` равен `7` (включая себя), а `pcccReply` начинается со смещения `reqIdLen` (`7`).
- Добавить helper `decodePcccField(buf, offset)` для переменного кодирования (`< 0xFF` / `0xFF + uint16LE`).
- В `handlePCCCRead` и `handlePCCCWrite`:
  - Обновить `typeMap` на спецификационные коды (`0x84..0x91`), **убрать fallback `|| "N"`** — при неизвестном/зарезервированном `fileType` возвращать `STS=0x10`.
  - Исправить проверку Float с `0x8b` на `0x8a`.
  - Строго проверять длину полезной нагрузки: для `Read` `offset === data.length`, для `Write` `offset + byteSize === data.length` (иначе `STS=0x10`) — тогда симулятор реально воспроизводит поведение SLC 5/05 из `docs/tcp_dump.md`.
  - Исправить запись 16-битных значений в ответ (`writeUInt16LE(val & 0xffff, ...)` вместо `writeInt16LE`), чтобы чтение `B3:0` (`0xabcd`) не падало с `RangeError`.

### Шаг 5. Обновить существующие и добавить новые тесты
- Обновить `test/pccc-utils.test.ts`:
  - Явные проверки числовых hex-кодов для всех членов `PCCCFileType` (не только сравнение enum с самим собой).
  - Точный байтовый регрессионный тест запроса `N12:12` (TNS `0x0082`) из `docs/tcp_dump.md`:
    - CIP Execute PCCC: `4b 02 20 67 24 01 07 01 00 78 56 34 12`
    - PCCC Command: `0f 00 82 00 a2 02 0c 89 0c 00` (10 байт).
  - Тесты `buildPCCCReadCommand` и `buildPCCCWriteCommand`:
    - Обычные адреса (`< 255`) → 5-байтный заголовок.
    - Граничные значения: `254` (1 байт `0xFE`), `255` (3 байта `0xFF 0xFF 0x00`), `256` (`0xFF 0x00 0x01`), `300` (`0xFF 0x2C 0x01`) для каждого поля (`fileNumber`, `elementNumber`, `subElement`) и их комбинаций.
    - Ошибки границ: `byteSize > 255`, `count <= 0`, `elementNumber > 65535` или `< 0`.
  - Тесты `parseCIPPcccReply`:
    - Точный ответ с ошибкой из `docs/tcp_dump.md`: `cb 00 00 00 07 01 00 78 56 34 12 4f 10 82 00` → `pccc_error` с `tns=0x0082, sts=0x10, extSts=undefined`.
    - Успешный ответ чтения `N12:12`: `cb 00 00 00 07 01 00 78 56 34 12 4f 00 82 00 39 05` → `ok` с `tns=0x0082, data=<Buffer 39 05>` (значение `1337`).
    - Ответ с `STS=0xF0` + `EXT_STS=0x06` → `extSts=0x06`; ответ с `STS=0x50` и лишним байтом → `extSts=undefined`.
    - Переменный `Requestor ID` длиной 9 байт (`09 ...`).
    - CIP-ошибка `generalStatus !== 0` (с `addStatusSize = 0` и `addStatusSize = 1`) с извлечением `TNS` по `dataOffset + reqIdLen + 2`.
    - Невалидные/усечённые буферы (`reqIdLen = 0`, нехватка байт до 4-байтного PCCC-заголовка).
- Обновить `test/cip-pccc-read.test.ts`:
  - Перевести `encodeCannedResponse` и проверку на строке 366 на `decodePCCCThreeAddrHeader` вместо захардкоженного `readUInt16LE(3)`/`readUInt16LE(5)`.
  - Добавить unit-тест `_handleCIPReply` на `cip-pccc-endpoint` с сырым буфером из `docs/tcp_dump.md` (проверка немедленного `reject` с `PCCC_ERR.STATUS` вместо таймаута).
- Добавить `test/cip-pccc.e2e.test.ts`:
  - Запуск `simulator/server.js` с `PLC_TYPE=micrologix` на отдельном порту.
  - Полный E2E цикл по TCP: `RegisterSession` → `cip-pccc-read` (single `N7:1`, multi-element `N7:0` count=3, float `F8:0`, bit `B3:0/0`, batch array + alias map) → `cip-pccc-write` (scalar `N7:2`, float `F8:1`, bit RMW `B3:1/4`) → чтение несуществующего файла (`N99:0`) возвращает `PCCC_ERR.STATUS` (`STS=0x10`) немедленно без таймаута.

### Шаг 6. Пересборка артефактов
- Выполнить `npm run build` (`tsc`), чтобы обновить скомпилированные файлы в `nodes/*.js`.

---

## 5. Риски регрессий и меры снижения

| Риск | Вероятность / влияние | Мера снижения |
| --- | --- | --- |
| Рассинхрон `src/*.ts` и `nodes/*.js` (Node-RED загружает `nodes/*.js`) | Высокий | Обязательный шаг `npm run build` и запуск E2E-тестов против `nodes/*.js` (как в `test/raw-request.e2e.test.ts`) |
| Поломка сторонних тестов/интеграций, завязанных на старый `simulator/server.js` (если кто-то слал старый невалидный формат) | Низкий | `simulator/server.js` обновляется атомарно с клиентом; проверяются все существующие тесты (`npm test`) |
| Ошибка на границе `255` (`>` вместо `>=`) | Средний | Выделенные unit-тесты на `254`, `255`, `256` для всех трёх адресных полей (`fileNumber`, `elementNumber`, `subElement`) |
| Изменение формата ошибки `PCCC error: STS=0x10`, ломающее `Catch`-ноды или `cip-pccc-read` partial failure | Средний | Сохранить прежний формат строки `PCCC error: STS=0x...` и код `PCCC_ERR.STATUS`; покрыть тестами |
| Чтение/запись `count` > 1 с переполнением 1-байтного `ByteSize` (`> 255`) | Средний | Явная валидация `1..255` в `buildPCCCThreeAddrHeader` + unit-тест |
| Удаление `PCCCFileType.MSD` | Низкий | Проверено grep по всему репозиторию — ссылок нет; значение `0x8c` по 1770-RM516 принадлежит `INPUT` |

---

## 6. Явно вне рамок данного исправления (follow-up)

Чтобы не раздувать патч и не вносить непроверенных изменений поведения без теста на живом железе, следующие особенности PCCC зафиксированы отдельно:
- Байтовый swap символов внутри 16-битных слов для `ST` (String) и декодирование `A` (ASCII) на SLC 500 — требует проверки на живом SLC 5/05 и затрагивает текущие ожидания тестов `ST9:0`.
- Именованные битовые суб-элементы Timer/Counter/Control (`.EN`, `.TT`, `.DN`, `.CU`, `.CD`, `.OV`, `.UN`, `.CTL`, `.LEN`, `.POS`) — сейчас мапятся в `subElement = 0` без установки `bitNumber` и без чтения одного слова.
- Адресация многословных модулей I/O (`O:slot.word/bit`, `I:slot.word/bit`) и сокращённый битовый синтаксис (`B3/21`).
- Атомарная битовая запись по маске (`FNC=0xAB`) вместо текущего RMW (`0xA2` + `0xAA`) в `cip-pccc-write.ts`.
- Автоматическое разбиение чтения больших массивов на чанки под MTU SLC 5/05 (~236–240 байт).
- Немедленный reject ожидающих запросов при `encapStatus !== 0` в `_handleSendRRDataResponse`.

---

## 7. Перечень обязательных проверок

1. **Компиляция TypeScript**:
   - `npm run build` завершается без ошибок и предупреждений; `nodes/*.js` обновлены.
2. **Полный набор Jest-тестов**:
   - `npm test` — все существующие и новые unit- и E2E-тесты проходят на 100%.
3. **Побайтовая верификация по `docs/tcp_dump.md`**:
   - Запрос `N12:12` (TNS `0x0082`) даёт ровно `4b 02 20 67 24 01 07 01 00 78 56 34 12 0f 00 82 00 a2 02 0c 89 0c 00`.
   - Ответ SLC 5/05 `cb 00 00 00 07 01 00 78 56 34 12 4f 10 82 00` мгновенно (без таймаута) приводит к `PCCC error: STS=0x10` с `code = "PCCC_STATUS"`.
4. **Проверка расширенной адресации и границ**:
   - Корректное кодирование/декодирование для значений `0`, `12`, `254`, `255`, `256`, `300` в `fileNumber`, `elementNumber`, `subElement`.
   - Выброс ошибки при `effectiveByteCount > 255` и `count < 1`.
5. **E2E-проверка с `simulator/server.js`**:
   - Чтение/запись `N`, `F`, `B` (включая `B3:0` со значением `0xabcd` и битовый RMW), batch-чтение, обработка `STS=0x10` на профиле `micrologix`.
6. **Проверка на живом SLC 5/05 (`10.0.0.86`) после деплоя в Node-RED** — **ПРОТОКОЛЬНАЯ ЧАСТЬ ВЕРИФИЦИРОВАНА (2026-12-15)**:
   - Живой дамп (`eth1`, `10.0.0.100 ↔ 10.0.0.86:44818`) побайтово подтвердил все требования п. 7.6:
     - Запрос `N12:12` (`16:46:09.512377`, TCP payload 63 байта): `4b 02 20 67 24 01 | 07 01 00 78 56 34 12` + 10-байтная PCCC-команда `0f 00 77 0d a2 02 0c 89 0c 00` (`TNS=0x0D77`, `File=12`, `Type=0x89`, `Elem=12`, `SubElem=0`).
     - Ответ SLC 5/05 (`16:46:09.525866`, через 13.5 мс, 57 байт): `cb 00 00 00 | 07 01 00 78 56 34 12` + `4f 00 77 0d 88 13` (`STS=0x00`, `TNS=0x0D77`, данные `0x1388` = `5000`).
     - Следующий запрос в batch — `N33:14` (`16:46:09.526143`, через 0.28 мс после ответа): `0f 00 78 0d a2 02 21 89 0e 00` (`TNS=0x0D78`, `File=33`, `Type=0x89`, `Elem=14`, `SubElem=0`).
