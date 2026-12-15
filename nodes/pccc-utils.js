"use strict";
/**
 * PCCC (Programmable Controller Communication Commands) protocol utilities.
 * Used for SLC500, MicroLogix, PLC-5 over EtherNet/IP.
 *
 * PCCC commands are encapsulated in CIP using:
 * - Service: 0x4B (Execute PCCC)
 * - Class: 0x67 (PCCC Object)
 * - Instance: 0x01
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.PCCC_FNC = exports.PCCC_CMD = exports.PCCC_ERR = void 0;
exports.pcccError = pcccError;
exports.isPcccConnectionError = isPcccConnectionError;
exports.parsePCCCAddress = parsePCCCAddress;
exports.encodePCCCAddressField = encodePCCCAddressField;
exports.decodePCCCAddressField = decodePCCCAddressField;
exports.decodePCCCThreeAddrHeader = decodePCCCThreeAddrHeader;
exports.buildPCCCThreeAddrHeader = buildPCCCThreeAddrHeader;
exports.buildPCCCReadCommand = buildPCCCReadCommand;
exports.buildPCCCWriteCommand = buildPCCCWriteCommand;
exports.parsePCCCReadResponse = parsePCCCReadResponse;
exports.buildCIPPcccMessage = buildCIPPcccMessage;
exports.parseCIPPcccReply = parseCIPPcccReply;
exports.pcccTypeName = pcccTypeName;
exports.getResponseElementSize = getResponseElementSize;
exports.parsePCCCAddressList = parsePCCCAddressList;
exports.normalizePCCCBatch = normalizePCCCBatch;
const types_1 = require("./types");
const utils_1 = require("./utils");
/**
 * Error codes attached to PCCC endpoint errors so callers can distinguish
 * transport/timeout failures (fail-fast) from per-address PLC refusals.
 */
exports.PCCC_ERR = {
    CONNECTION: "PCCC_CONNECTION",
    TIMEOUT: "PCCC_TIMEOUT",
    STATUS: "PCCC_STATUS",
};
function pcccError(message, code) {
    const err = new Error(message);
    err.code = code;
    return err;
}
function isPcccConnectionError(err) {
    return Boolean(err &&
        typeof err === "object" &&
        (err.code === exports.PCCC_ERR.CONNECTION || err.code === exports.PCCC_ERR.TIMEOUT));
}
/**
 * File type letter → PCCCFileType mapping.
 */
const FILE_TYPE_MAP = {
    O: { type: types_1.PCCCFileType.OUTPUT, size: 2 },
    I: { type: types_1.PCCCFileType.INPUT, size: 2 },
    S: { type: types_1.PCCCFileType.STATUS, size: 2 },
    B: { type: types_1.PCCCFileType.BIT, size: 2 },
    T: { type: types_1.PCCCFileType.TIMER, size: 6 }, // 3 words (PRE, ACC, CTL)
    C: { type: types_1.PCCCFileType.COUNTER, size: 6 }, // 3 words
    R: { type: types_1.PCCCFileType.CONTROL, size: 6 }, // 3 words
    N: { type: types_1.PCCCFileType.INTEGER, size: 2 },
    F: { type: types_1.PCCCFileType.FLOAT, size: 4 },
    ST: { type: types_1.PCCCFileType.STRING, size: 84 }, // 82 chars + 2 byte length
    A: { type: types_1.PCCCFileType.ASCII, size: 2 },
    L: { type: types_1.PCCCFileType.LONG, size: 4 },
};
/**
 * Timer/Counter sub-element mapping.
 */
const TIMER_COUNTER_SUB = {
    CTL: 0,
    PRE: 1,
    ACC: 2,
    EN: 0, // bit in CTL word
    TT: 0,
    DN: 0,
    CU: 0,
    CD: 0,
    OV: 0,
    UN: 0,
};
/**
 * Parse a PCCC address string into structured components.
 *
 * Supported formats:
 *   N7:0      → Integer file 7, element 0
 *   F8:0      → Float file 8, element 0
 *   B3:0/5    → Bit file 3, element 0, bit 5
 *   N7:0/3    → Integer file 7, element 0, bit 3
 *   T4:0      → Timer file 4, element 0 (all sub-elements)
 *   T4:0.ACC  → Timer file 4, element 0, accumulator
 *   T4:0.PRE  → Timer file 4, element 0, preset
 *   C5:0.ACC  → Counter file 5, element 0, accumulator
 *   S:1       → Status file, element 1
 *   S:1/5     → Status file, element 1, bit 5
 *   O:0       → Output file, element 0
 *   O:0/0     → Output file, element 0, bit 0
 *   I:1/0     → Input file, element 1, bit 0
 *   ST9:0     → String file 9, element 0
 *   L10:0     → Long file 10, element 0
 */
function parsePCCCAddress(addr) {
    addr = addr.trim().toUpperCase();
    // Match pattern: TYPE[NUM]:ELEM[.SUB][/BIT] or TYPE:ELEM[/BIT]
    // Examples: N7:0, F8:0, B3:0/5, T4:0.ACC, S:1/5, ST9:0, O:0/0
    const regex = /^(ST|[A-Z])(\d*):(\d+)(?:\.(\w+))?(?:\/(\d+))?$/;
    const match = addr.match(regex);
    if (!match) {
        throw new Error(`Invalid PCCC address: "${addr}"`);
    }
    const [, typeLetter, fileNumStr, elemStr, subElem, bitStr] = match;
    const fileInfo = FILE_TYPE_MAP[typeLetter];
    if (!fileInfo) {
        throw new Error(`Unknown PCCC file type: "${typeLetter}"`);
    }
    // File number: for S, O, I it's implicit (S=2, O=0, I=1) if not specified
    let fileNumber;
    if (fileNumStr === "") {
        // Default file numbers for types that don't require explicit number
        const defaults = { O: 0, I: 1, S: 2 };
        fileNumber = defaults[typeLetter] ?? 0;
    }
    else {
        fileNumber = parseInt(fileNumStr, 10);
    }
    const elementNumber = parseInt(elemStr, 10);
    // Sub-element (for Timer/Counter/Control: .PRE, .ACC, .CTL)
    let subElement = 0;
    if (subElem) {
        const subVal = TIMER_COUNTER_SUB[subElem];
        if (subVal !== undefined) {
            subElement = subVal;
        }
        else {
            throw new Error(`Unknown sub-element: "${subElem}" in address "${addr}"`);
        }
    }
    // Bit number
    const bitNumber = bitStr !== undefined ? parseInt(bitStr, 10) : null;
    return {
        fileType: fileInfo.type,
        fileNumber,
        elementNumber,
        subElement,
        bitNumber,
        typeLetter,
        elementSize: fileInfo.size,
        displayAddress: addr,
    };
}
/**
 * Encode a PCCC 3-address field (fileNumber, elementNumber, or subElement)
 * per 1770-RM516 ch. 7:
 *   - 0..254 (< 0xFF): 1 byte
 *   - 255..65535 (>= 0xFF): 3 bytes [0xFF, low, high] (uint16LE)
 */
function encodePCCCAddressField(value, fieldName = "field") {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
        throw new RangeError(`Invalid PCCC ${fieldName}: ${value} (expected integer 0..65535)`);
    }
    if (value < 0xff) {
        return Buffer.from([value]);
    }
    const buf = Buffer.alloc(3);
    buf[0] = 0xff;
    buf.writeUInt16LE(value, 1);
    return buf;
}
/**
 * Decode a variable-length PCCC 3-address field starting at `offset`.
 */
function decodePCCCAddressField(buf, offset) {
    if (offset < 0 || offset >= buf.length) {
        throw new RangeError(`Truncated PCCC address field at offset ${offset} (buffer length ${buf.length})`);
    }
    const first = buf[offset];
    if (first < 0xff) {
        return { value: first, nextOffset: offset + 1 };
    }
    if (offset + 3 > buf.length) {
        throw new RangeError(`Truncated extended PCCC address field at offset ${offset} (buffer length ${buf.length})`);
    }
    return {
        value: buf.readUInt16LE(offset + 1),
        nextOffset: offset + 3,
    };
}
/**
 * Decode a PCCC 3-address command header (byteSize + fileNumber + fileType + elementNumber + subElement).
 */
function decodePCCCThreeAddrHeader(buf) {
    if (buf.length < 1) {
        throw new RangeError("Truncated PCCC 3-address header: empty buffer");
    }
    const byteSize = buf[0];
    const fileField = decodePCCCAddressField(buf, 1);
    if (fileField.nextOffset >= buf.length) {
        throw new RangeError("Truncated PCCC 3-address header: missing fileType");
    }
    const fileType = buf[fileField.nextOffset];
    const elemField = decodePCCCAddressField(buf, fileField.nextOffset + 1);
    const subField = decodePCCCAddressField(buf, elemField.nextOffset);
    return {
        byteSize,
        fileNumber: fileField.value,
        fileType,
        elementNumber: elemField.value,
        subElement: subField.value,
        headerLength: subField.nextOffset,
    };
}
/**
 * Build a PCCC 3-address header:
 * [ByteSize(1)] [FileNumber(1|3)] [FileType(1)] [ElementNumber(1|3)] [SubElement(1|3)]
 */
function buildPCCCThreeAddrHeader(byteCount, addr) {
    if (!Number.isInteger(byteCount) || byteCount < 1 || byteCount > 0xff) {
        throw new RangeError(`Invalid PCCC byte size: ${byteCount} (expected integer 1..255)`);
    }
    return Buffer.concat([
        Buffer.from([byteCount]),
        encodePCCCAddressField(addr.fileNumber, "fileNumber"),
        Buffer.from([addr.fileType]),
        encodePCCCAddressField(addr.elementNumber, "elementNumber"),
        encodePCCCAddressField(addr.subElement, "subElement"),
    ]);
}
/**
 * Build a PCCC "Protected Typed Logical Read with Three Address Fields" command.
 * CMD=0x0F, FNC=0xA2
 */
function buildPCCCReadCommand(addr, elementCount = 1) {
    if (!Number.isInteger(elementCount) || elementCount < 1) {
        throw new RangeError(`Invalid PCCC element count: ${elementCount} (expected integer >= 1)`);
    }
    const byteCount = addr.elementSize * elementCount;
    // For Timer/Counter/Control with sub-element, read just that word
    const effectiveByteCount = (addr.fileType === types_1.PCCCFileType.TIMER ||
        addr.fileType === types_1.PCCCFileType.COUNTER ||
        addr.fileType === types_1.PCCCFileType.CONTROL) &&
        addr.subElement > 0
        ? 2 * elementCount // single word per element
        : byteCount;
    return buildPCCCThreeAddrHeader(effectiveByteCount, addr);
}
/**
 * Build a PCCC "Protected Typed Logical Write with Three Address Fields" command.
 * CMD=0x0F, FNC=0xAA
 */
function buildPCCCWriteCommand(addr, value) {
    let valueBytes;
    switch (addr.fileType) {
        case types_1.PCCCFileType.BIT:
        case types_1.PCCCFileType.INTEGER:
        case types_1.PCCCFileType.OUTPUT:
        case types_1.PCCCFileType.INPUT:
        case types_1.PCCCFileType.STATUS: {
            valueBytes = Buffer.alloc(2);
            if (typeof value === "boolean") {
                valueBytes.writeInt16LE(value ? 1 : 0, 0);
            }
            else {
                valueBytes.writeInt16LE(Number(value), 0);
            }
            break;
        }
        case types_1.PCCCFileType.FLOAT: {
            valueBytes = Buffer.alloc(4);
            valueBytes.writeFloatLE(Number(value), 0);
            break;
        }
        case types_1.PCCCFileType.LONG: {
            valueBytes = Buffer.alloc(4);
            valueBytes.writeInt32LE(Number(value), 0);
            break;
        }
        case types_1.PCCCFileType.TIMER:
        case types_1.PCCCFileType.COUNTER:
        case types_1.PCCCFileType.CONTROL: {
            // Write to sub-element (single word)
            valueBytes = Buffer.alloc(2);
            valueBytes.writeInt16LE(Number(value), 0);
            break;
        }
        case types_1.PCCCFileType.STRING: {
            const str = String(value);
            valueBytes = Buffer.alloc(84); // 2 bytes length + 82 chars
            valueBytes.writeUInt16LE(Math.min(str.length, 82), 0);
            Buffer.from(str.substring(0, 82), "ascii").copy(valueBytes, 2);
            break;
        }
        default: {
            valueBytes = Buffer.alloc(2);
            valueBytes.writeInt16LE(Number(value), 0);
        }
    }
    const header = buildPCCCThreeAddrHeader(valueBytes.length, addr);
    return Buffer.concat([header, valueBytes]);
}
/**
 * Parse a PCCC read response into a JavaScript value.
 */
function parsePCCCReadResponse(data, addr) {
    if (data.length < 2)
        return null;
    let value;
    switch (addr.fileType) {
        case types_1.PCCCFileType.INTEGER:
        case types_1.PCCCFileType.BIT:
        case types_1.PCCCFileType.OUTPUT:
        case types_1.PCCCFileType.INPUT:
        case types_1.PCCCFileType.STATUS:
            value = data.readInt16LE(0);
            break;
        case types_1.PCCCFileType.FLOAT:
            value = data.length >= 4 ? data.readFloatLE(0) : null;
            break;
        case types_1.PCCCFileType.LONG:
            value = data.length >= 4 ? data.readInt32LE(0) : null;
            break;
        case types_1.PCCCFileType.TIMER:
        case types_1.PCCCFileType.COUNTER:
        case types_1.PCCCFileType.CONTROL:
            if (addr.subElement > 0) {
                // Single word (PRE or ACC)
                value = data.readInt16LE(0);
            }
            else {
                // Full element: { CTL, PRE, ACC }
                value = {
                    CTL: data.readUInt16LE(0),
                    PRE: data.length >= 4 ? data.readInt16LE(2) : 0,
                    ACC: data.length >= 6 ? data.readInt16LE(4) : 0,
                };
            }
            break;
        case types_1.PCCCFileType.STRING:
            if (data.length >= 2) {
                const len = data.readUInt16LE(0);
                value = data.slice(2, 2 + Math.min(len, data.length - 2)).toString("ascii");
            }
            else {
                value = "";
            }
            break;
        default:
            value = data.readInt16LE(0);
    }
    // Bit extraction
    if (addr.bitNumber !== null && typeof value === "number") {
        value = ((value >>> addr.bitNumber) & 1) === 1;
    }
    return value;
}
/**
 * Build the full CIP message for a PCCC command.
 * Wraps PCCC data inside CIP Execute PCCC service (0x4B) to PCCC Object (class 0x67, instance 1).
 */
function buildCIPPcccMessage(pcccCmd, pcccFnc, pcccData, tns = 0) {
    // PCCC command packet:
    // [CMD(1)] [STS(1)] [TNS(2)] [FNC(1)] [DATA(N)]
    const pcccPacket = Buffer.alloc(5 + pcccData.length);
    pcccPacket[0] = pcccCmd; // Command (0x0F = typed logical)
    pcccPacket[1] = 0x00; // Status (0 for requests)
    pcccPacket.writeUInt16LE(tns, 2); // Transaction number
    pcccPacket[4] = pcccFnc; // Function
    pcccData.copy(pcccPacket, 5);
    // CIP path: Class 0x67, Instance 1
    const cipPath = Buffer.from([0x20, 0x67, 0x24, 0x01]);
    // CIP Message Router request:
    // [Service(1)] [PathSize(1)] [Path(N)] [RequestData(N)]
    // Request data for Execute PCCC includes:
    // [Requester ID Length(1)] [CIP Vendor ID(2)] [CIP Serial(4)] [PCCC Packet]
    const requestData = Buffer.alloc(7 + pcccPacket.length);
    requestData[0] = 7; // Requester ID length
    requestData.writeUInt16LE(0x0001, 1); // Vendor ID (Rockwell)
    requestData.writeUInt32LE(0x12345678, 3); // Serial number (arbitrary)
    pcccPacket.copy(requestData, 7);
    const mr = Buffer.alloc(2 + cipPath.length + requestData.length);
    mr[0] = 0x4b; // Execute PCCC service
    mr[1] = cipPath.length / 2; // Path size in words
    cipPath.copy(mr, 2);
    requestData.copy(mr, 2 + cipPath.length);
    return mr;
}
/**
 * Parse a CIP Execute PCCC reply (service 0xCB).
 * Per CIPandPCCC_v1_1 Table 6, the Requestor ID length byte includes itself
 * (e.g. `07 01 00 78 56 34 12` is 7 bytes total), so PCCC starts at `dataOffset + reqIdLen`.
 * Per 1770-RM516 ch. 8, `EXT_STS` is present only when `(sts & 0xF0) === 0xF0`.
 */
function parseCIPPcccReply(cipReply) {
    if (cipReply.length < 4) {
        return {
            kind: "malformed",
            reason: `CIP reply too short (${cipReply.length} bytes)`,
        };
    }
    const service = cipReply[0];
    const generalStatus = cipReply[2];
    const addStatusSize = cipReply[3]; // in 16-bit words
    const dataOffset = 4 + addStatusSize * 2;
    if (generalStatus !== 0) {
        if (cipReply.length > dataOffset) {
            const responseData = cipReply.slice(dataOffset);
            const reqIdLen = responseData[0];
            if (reqIdLen >= 1 && responseData.length >= reqIdLen + 4) {
                const tns = responseData.readUInt16LE(reqIdLen + 2);
                return { kind: "cip_error", service, generalStatus, tns };
            }
        }
        return { kind: "cip_error", service, generalStatus };
    }
    if (cipReply.length <= dataOffset) {
        return {
            kind: "malformed",
            reason: `CIP reply missing PCCC payload (length=${cipReply.length}, dataOffset=${dataOffset})`,
        };
    }
    const responseData = cipReply.slice(dataOffset);
    const reqIdLen = responseData[0];
    if (reqIdLen < 1) {
        return {
            kind: "malformed",
            reason: `Invalid Requestor ID length: ${reqIdLen}`,
        };
    }
    const pcccOffset = reqIdLen;
    if (responseData.length < pcccOffset + 4) {
        return {
            kind: "malformed",
            reason: `Truncated PCCC reply (length=${responseData.length}, pcccOffset=${pcccOffset})`,
        };
    }
    const cmd = responseData[pcccOffset];
    const sts = responseData[pcccOffset + 1];
    const tns = responseData.readUInt16LE(pcccOffset + 2);
    if (sts !== 0) {
        if ((sts & 0xf0) === 0xf0 && responseData.length > pcccOffset + 4) {
            return {
                kind: "pccc_error",
                tns,
                cmd,
                sts,
                extSts: responseData[pcccOffset + 4],
            };
        }
        return { kind: "pccc_error", tns, cmd, sts };
    }
    return {
        kind: "ok",
        tns,
        cmd,
        data: responseData.slice(pcccOffset + 4),
    };
}
// PCCC command/function codes
exports.PCCC_CMD = {
    TYPED_LOGICAL: 0x0f,
};
exports.PCCC_FNC = {
    TYPED_READ_3ADDR: 0xa2,
    TYPED_WRITE_3ADDR: 0xaa,
};
/**
 * Type name for display.
 */
function pcccTypeName(addr) {
    const names = {
        O: "Output", I: "Input", S: "Status", B: "Bit", T: "Timer",
        C: "Counter", R: "Control", N: "Integer", F: "Float",
        ST: "String", A: "ASCII", L: "Long",
    };
    return names[addr.typeLetter] || "Unknown";
}
/**
 * Response element byte size for a PCCC address.
 * Timer/Counter/Control sub-elements return a single 2-byte word.
 */
function getResponseElementSize(addr) {
    if ((addr.fileType === types_1.PCCCFileType.TIMER ||
        addr.fileType === types_1.PCCCFileType.COUNTER ||
        addr.fileType === types_1.PCCCFileType.CONTROL) &&
        addr.subElement > 0) {
        return 2;
    }
    return addr.elementSize;
}
/**
 * Parse a newline- or comma-separated list of PCCC addresses, with optional `alias=address` entries.
 * Returns `[]` for blank input, `string[]` when no aliases are present, or `Record<string, string>`
 * when any entry defines an alias.
 */
function parsePCCCAddressList(text) {
    const rawEntries = String(text || "")
        .split(/[\r\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    if (rawEntries.length === 0) {
        return [];
    }
    let hasAlias = false;
    const parsed = [];
    const seenKeys = new Set();
    for (const entry of rawEntries) {
        const eqIndex = entry.indexOf("=");
        let key;
        let address;
        if (eqIndex !== -1) {
            hasAlias = true;
            key = entry.slice(0, eqIndex).trim();
            address = entry.slice(eqIndex + 1).trim();
            if (!key) {
                throw new Error(`Empty alias in PCCC address entry "${entry}"`);
            }
            if (!address) {
                throw new Error(`Empty address for alias "${key}"`);
            }
        }
        else {
            key = entry;
            address = entry;
        }
        if (seenKeys.has(key)) {
            throw new Error(`Duplicate key "${key}" in PCCC address list`);
        }
        seenKeys.add(key);
        parsed.push({ key, address });
    }
    if (!hasAlias) {
        return parsed.map((item) => item.address);
    }
    const map = {};
    for (const item of parsed) {
        map[item.key] = item.address;
    }
    return map;
}
/**
 * Normalize a batch input (non-empty string array or non-empty plain object of strings)
 * into an ordered `{ key, address }[]` list.
 */
function normalizePCCCBatch(input) {
    if (Array.isArray(input)) {
        if (input.length === 0) {
            throw new Error("Batch addresses array must not be empty");
        }
        return input.map((item, idx) => {
            if (typeof item !== "string" || item.trim().length === 0) {
                throw new Error(`Batch addresses[${idx}] must be a non-empty string`);
            }
            const trimmed = item.trim();
            return { key: trimmed, address: trimmed };
        });
    }
    if ((0, utils_1.isPlainObject)(input)) {
        const keys = Object.keys(input);
        if (keys.length === 0) {
            throw new Error("Batch addresses object must not be empty");
        }
        return keys.map((key) => {
            const val = input[key];
            if (typeof val !== "string" || val.trim().length === 0) {
                throw new Error(`Batch address for key "${key}" must be a non-empty string`);
            }
            return { key, address: val.trim() };
        });
    }
    throw new Error("Batch addresses must be a non-empty array of strings or a plain object mapping aliases to address strings");
}
//# sourceMappingURL=pccc-utils.js.map