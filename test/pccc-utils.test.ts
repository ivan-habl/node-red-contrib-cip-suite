import {
  parsePCCCAddress,
  encodePCCCAddressField,
  decodePCCCAddressField,
  decodePCCCThreeAddrHeader,
  buildPCCCThreeAddrHeader,
  buildPCCCReadCommand,
  buildPCCCWriteCommand,
  parsePCCCReadResponse,
  buildCIPPcccMessage,
  parseCIPPcccReply,
  pcccTypeName,
  getResponseElementSize,
  parsePCCCAddressList,
  normalizePCCCBatch,
  PCCC_ERR,
  pcccError,
  isPcccConnectionError,
} from "../src/pccc-utils";
import { PCCCFileType } from "../src/types";

// ── PCCCFileType spec codes (1770-RM516 ch. 7) ──

describe("PCCCFileType codes (1770-RM516)", () => {
  it("matches exact Allen-Bradley PCCC file type hex codes", () => {
    expect(PCCCFileType.STATUS).toBe(0x84);
    expect(PCCCFileType.BIT).toBe(0x85);
    expect(PCCCFileType.TIMER).toBe(0x86);
    expect(PCCCFileType.COUNTER).toBe(0x87);
    expect(PCCCFileType.CONTROL).toBe(0x88);
    expect(PCCCFileType.INTEGER).toBe(0x89);
    expect(PCCCFileType.FLOAT).toBe(0x8a);
    expect(PCCCFileType.OUTPUT).toBe(0x8b);
    expect(PCCCFileType.INPUT).toBe(0x8c);
    expect(PCCCFileType.STRING).toBe(0x8d);
    expect(PCCCFileType.ASCII).toBe(0x8e);
    expect(PCCCFileType.BCD).toBe(0x8f);
    expect(PCCCFileType.LONG).toBe(0x91);
  });
});

// ── parsePCCCAddress ──

describe("parsePCCCAddress", () => {
  it("parses integer address N7:0", () => {
    const a = parsePCCCAddress("N7:0");
    expect(a.fileType).toBe(PCCCFileType.INTEGER);
    expect(a.fileNumber).toBe(7);
    expect(a.elementNumber).toBe(0);
    expect(a.subElement).toBe(0);
    expect(a.bitNumber).toBeNull();
    expect(a.typeLetter).toBe("N");
    expect(a.elementSize).toBe(2);
  });

  it("parses float address F8:5", () => {
    const a = parsePCCCAddress("F8:5");
    expect(a.fileType).toBe(PCCCFileType.FLOAT);
    expect(a.fileNumber).toBe(8);
    expect(a.elementNumber).toBe(5);
    expect(a.elementSize).toBe(4);
  });

  it("parses bit address B3:0/5", () => {
    const a = parsePCCCAddress("B3:0/5");
    expect(a.fileType).toBe(PCCCFileType.BIT);
    expect(a.fileNumber).toBe(3);
    expect(a.elementNumber).toBe(0);
    expect(a.bitNumber).toBe(5);
  });

  it("parses integer bit access N7:0/3", () => {
    const a = parsePCCCAddress("N7:0/3");
    expect(a.fileType).toBe(PCCCFileType.INTEGER);
    expect(a.bitNumber).toBe(3);
  });

  it("parses timer T4:0", () => {
    const a = parsePCCCAddress("T4:0");
    expect(a.fileType).toBe(PCCCFileType.TIMER);
    expect(a.fileNumber).toBe(4);
    expect(a.subElement).toBe(0);
    expect(a.elementSize).toBe(6);
  });

  it("parses timer sub-element T4:0.ACC", () => {
    const a = parsePCCCAddress("T4:0.ACC");
    expect(a.fileType).toBe(PCCCFileType.TIMER);
    expect(a.subElement).toBe(2);
  });

  it("parses timer sub-element T4:0.PRE", () => {
    const a = parsePCCCAddress("T4:0.PRE");
    expect(a.subElement).toBe(1);
  });

  it("parses counter C5:0.ACC", () => {
    const a = parsePCCCAddress("C5:0.ACC");
    expect(a.fileType).toBe(PCCCFileType.COUNTER);
    expect(a.subElement).toBe(2);
  });

  it("parses output O:0", () => {
    const a = parsePCCCAddress("O:0");
    expect(a.fileType).toBe(PCCCFileType.OUTPUT);
    expect(a.fileNumber).toBe(0);
    expect(a.elementNumber).toBe(0);
  });

  it("parses input with bit I:1/0", () => {
    const a = parsePCCCAddress("I:1/0");
    expect(a.fileType).toBe(PCCCFileType.INPUT);
    expect(a.fileNumber).toBe(1);
    expect(a.elementNumber).toBe(1);
    expect(a.bitNumber).toBe(0);
  });

  it("parses status S:1/5", () => {
    const a = parsePCCCAddress("S:1/5");
    expect(a.fileType).toBe(PCCCFileType.STATUS);
    expect(a.fileNumber).toBe(2); // default
    expect(a.bitNumber).toBe(5);
  });

  it("parses string ST9:0", () => {
    const a = parsePCCCAddress("ST9:0");
    expect(a.fileType).toBe(PCCCFileType.STRING);
    expect(a.fileNumber).toBe(9);
    expect(a.elementSize).toBe(84);
  });

  it("parses long L10:0", () => {
    const a = parsePCCCAddress("L10:0");
    expect(a.fileType).toBe(PCCCFileType.LONG);
    expect(a.fileNumber).toBe(10);
    expect(a.elementSize).toBe(4);
  });

  it("is case-insensitive", () => {
    const a = parsePCCCAddress("n7:0");
    expect(a.fileType).toBe(PCCCFileType.INTEGER);
  });

  it("throws on invalid address", () => {
    expect(() => parsePCCCAddress("INVALID")).toThrow("Invalid PCCC address");
  });

  it("throws on unknown file type", () => {
    expect(() => parsePCCCAddress("X1:0")).toThrow("Unknown PCCC file type");
  });
});

// ── 3-address field encoding/decoding ──

describe("encodePCCCAddressField / decodePCCCAddressField", () => {
  it("encodes 0..254 as 1 byte and 255..65535 as [0xFF, low, high]", () => {
    expect(encodePCCCAddressField(0)).toEqual(Buffer.from([0x00]));
    expect(encodePCCCAddressField(12)).toEqual(Buffer.from([0x0c]));
    expect(encodePCCCAddressField(254)).toEqual(Buffer.from([0xfe]));
    expect(encodePCCCAddressField(255)).toEqual(Buffer.from([0xff, 0xff, 0x00]));
    expect(encodePCCCAddressField(256)).toEqual(Buffer.from([0xff, 0x00, 0x01]));
    expect(encodePCCCAddressField(300)).toEqual(Buffer.from([0xff, 0x2c, 0x01]));
    expect(encodePCCCAddressField(65535)).toEqual(Buffer.from([0xff, 0xff, 0xff]));
  });

  it("round-trips boundary values via decodePCCCAddressField", () => {
    for (const v of [0, 12, 254, 255, 256, 300, 65535]) {
      const encoded = encodePCCCAddressField(v);
      const decoded = decodePCCCAddressField(encoded, 0);
      expect(decoded.value).toBe(v);
      expect(decoded.nextOffset).toBe(encoded.length);
    }
  });

  it("throws RangeError for out-of-range or non-integer field values", () => {
    expect(() => encodePCCCAddressField(-1, "elementNumber")).toThrow(RangeError);
    expect(() => encodePCCCAddressField(65536, "elementNumber")).toThrow(RangeError);
    expect(() => encodePCCCAddressField(1.5, "fileNumber")).toThrow(RangeError);
  });
});

// ── buildPCCCReadCommand ──

describe("buildPCCCReadCommand", () => {
  it("builds compact 5-byte read header for N7:0", () => {
    const addr = parsePCCCAddress("N7:0");
    const cmd = buildPCCCReadCommand(addr);
    expect(cmd).toEqual(Buffer.from([0x02, 0x07, 0x89, 0x00, 0x00]));
    expect(decodePCCCThreeAddrHeader(cmd)).toEqual({
      byteSize: 2,
      fileNumber: 7,
      fileType: 0x89,
      elementNumber: 0,
      subElement: 0,
      headerLength: 5,
    });
  });

  it("builds read for F8:3 with count=2", () => {
    const addr = parsePCCCAddress("F8:3");
    const cmd = buildPCCCReadCommand(addr, 2);
    expect(cmd).toEqual(Buffer.from([0x08, 0x08, 0x8a, 0x03, 0x00]));
  });

  it("builds read for timer sub-element T4:0.ACC (single word)", () => {
    const addr = parsePCCCAddress("T4:0.ACC");
    const cmd = buildPCCCReadCommand(addr);
    expect(cmd).toEqual(Buffer.from([0x02, 0x04, 0x86, 0x00, 0x02]));
  });

  it("builds read for full timer T4:0 (6 bytes)", () => {
    const addr = parsePCCCAddress("T4:0");
    const cmd = buildPCCCReadCommand(addr);
    expect(cmd[0]).toBe(6);  // full element: 6 bytes
    expect(cmd.length).toBe(5);
  });

  it("handles extended boundary values 254, 255, 256, 300 in file, element, and subElement", () => {
    const n254 = buildPCCCReadCommand(parsePCCCAddress("N254:254"));
    expect(n254).toEqual(Buffer.from([0x02, 0xfe, 0x89, 0xfe, 0x00]));

    const n255 = buildPCCCReadCommand(parsePCCCAddress("N255:255"));
    expect(n255).toEqual(Buffer.from([0x02, 0xff, 0xff, 0x00, 0x89, 0xff, 0xff, 0x00, 0x00]));

    const n256 = buildPCCCReadCommand(parsePCCCAddress("N256:300"));
    expect(n256).toEqual(Buffer.from([0x02, 0xff, 0x00, 0x01, 0x89, 0xff, 0x2c, 0x01, 0x00]));

    const withSub255 = buildPCCCThreeAddrHeader(2, {
      fileType: PCCCFileType.INTEGER,
      fileNumber: 7,
      elementNumber: 255,
      subElement: 300,
      bitNumber: null,
      typeLetter: "N",
      elementSize: 2,
      displayAddress: "N7:255.300",
    });
    expect(withSub255).toEqual(
      Buffer.from([0x02, 0x07, 0x89, 0xff, 0xff, 0x00, 0xff, 0x2c, 0x01])
    );
    expect(decodePCCCThreeAddrHeader(withSub255)).toEqual({
      byteSize: 2,
      fileNumber: 7,
      fileType: 0x89,
      elementNumber: 255,
      subElement: 300,
      headerLength: 9,
    });
  });

  it("throws RangeError on invalid count, byteSize > 255, or out-of-range elementNumber", () => {
    expect(() => buildPCCCReadCommand(parsePCCCAddress("N7:0"), 0)).toThrow(RangeError);
    expect(() => buildPCCCReadCommand(parsePCCCAddress("N7:0"), -1)).toThrow(RangeError);
    expect(() => buildPCCCReadCommand(parsePCCCAddress("N7:0"), 200)).toThrow(RangeError);
    expect(() => buildPCCCReadCommand(parsePCCCAddress("ST9:0"), 4)).toThrow(RangeError);
    expect(() =>
      buildPCCCReadCommand({
        ...parsePCCCAddress("N7:0"),
        elementNumber: 65536,
      })
    ).toThrow(RangeError);
    expect(() =>
      buildPCCCReadCommand({
        ...parsePCCCAddress("N7:0"),
        elementNumber: -1,
      })
    ).toThrow(RangeError);
  });
});

// ── buildPCCCWriteCommand ──

describe("buildPCCCWriteCommand", () => {
  it("builds compact 5-byte header + write value for N7:0 = 42", () => {
    const addr = parsePCCCAddress("N7:0");
    const cmd = buildPCCCWriteCommand(addr, 42);
    expect(cmd.length).toBe(5 + 2); // 5-byte header + 2 bytes INT
    expect(cmd[0]).toBe(2);  // byte size
    expect(cmd[2]).toBe(0x89);
    expect(cmd.readInt16LE(5)).toBe(42); // value
  });

  it("builds write for F8:0 = 3.14", () => {
    const addr = parsePCCCAddress("F8:0");
    const cmd = buildPCCCWriteCommand(addr, 3.14);
    expect(cmd.length).toBe(5 + 4);
    expect(cmd[2]).toBe(0x8a);
    expect(cmd.readFloatLE(5)).toBeCloseTo(3.14, 2);
  });

  it("builds write for boolean B3:0 = true", () => {
    const addr = parsePCCCAddress("B3:0");
    const cmd = buildPCCCWriteCommand(addr, true);
    expect(cmd.length).toBe(5 + 2);
    expect(cmd[2]).toBe(0x85);
    expect(cmd.readInt16LE(5)).toBe(1);
  });

  it("builds write for string ST9:0", () => {
    const addr = parsePCCCAddress("ST9:0");
    const cmd = buildPCCCWriteCommand(addr, "Hello");
    expect(cmd.length).toBe(5 + 84);
    expect(cmd.readUInt16LE(5)).toBe(5); // string length
    expect(cmd.slice(7, 12).toString("ascii")).toBe("Hello");
  });

  it("builds write for long L10:0 = 100000", () => {
    const addr = parsePCCCAddress("L10:0");
    const cmd = buildPCCCWriteCommand(addr, 100000);
    expect(cmd.length).toBe(5 + 4);
    expect(cmd.readInt32LE(5)).toBe(100000);
  });

  it("uses extended 3-byte address encoding for >= 255 in write commands", () => {
    const cmd = buildPCCCWriteCommand(parsePCCCAddress("N255:300"), 1234);
    expect(cmd.slice(0, 9)).toEqual(
      Buffer.from([0x02, 0xff, 0xff, 0x00, 0x89, 0xff, 0x2c, 0x01, 0x00])
    );
    expect(cmd.readInt16LE(9)).toBe(1234);
  });

  const fieldMatrix: Array<["fileNumber" | "elementNumber" | "subElement", number]> = [];
  for (const field of ["fileNumber", "elementNumber", "subElement"] as const) {
    for (const val of [0, 12, 254, 255, 256, 300]) {
      fieldMatrix.push([field, val]);
    }
  }

  it.each(fieldMatrix)(
    "round-trips %s=%d in both read and write 3-address headers",
    (field, value) => {
      const addr = {
        ...parsePCCCAddress("N7:1"),
        [field]: value,
      };
      const readCmd = buildPCCCReadCommand(addr);
      const decodedRead = decodePCCCThreeAddrHeader(readCmd);
      expect(decodedRead[field]).toBe(value);
      expect(decodedRead.headerLength).toBe(readCmd.length);

      const writeCmd = buildPCCCWriteCommand(addr, 4321);
      const decodedWrite = decodePCCCThreeAddrHeader(writeCmd);
      expect(decodedWrite[field]).toBe(value);
      expect(writeCmd.readInt16LE(decodedWrite.headerLength)).toBe(4321);
    }
  );
});

// ── parsePCCCReadResponse ──

describe("parsePCCCReadResponse", () => {
  it("parses integer response", () => {
    const addr = parsePCCCAddress("N7:0");
    const data = Buffer.alloc(2);
    data.writeInt16LE(1234, 0);
    expect(parsePCCCReadResponse(data, addr)).toBe(1234);
  });

  it("parses negative integer", () => {
    const addr = parsePCCCAddress("N7:0");
    const data = Buffer.alloc(2);
    data.writeInt16LE(-500, 0);
    expect(parsePCCCReadResponse(data, addr)).toBe(-500);
  });

  it("parses float response", () => {
    const addr = parsePCCCAddress("F8:0");
    const data = Buffer.alloc(4);
    data.writeFloatLE(3.14, 0);
    expect(parsePCCCReadResponse(data, addr)).toBeCloseTo(3.14, 2);
  });

  it("parses bit extraction B3:0/5 from 0x0020", () => {
    const addr = parsePCCCAddress("B3:0/5");
    const data = Buffer.alloc(2);
    data.writeInt16LE(0x0020, 0); // bit 5 set
    expect(parsePCCCReadResponse(data, addr)).toBe(true);
  });

  it("parses bit extraction B3:0/5 from 0x0000", () => {
    const addr = parsePCCCAddress("B3:0/5");
    const data = Buffer.alloc(2);
    data.writeInt16LE(0x0000, 0);
    expect(parsePCCCReadResponse(data, addr)).toBe(false);
  });

  it("parses full timer (CTL/PRE/ACC)", () => {
    const addr = parsePCCCAddress("T4:0");
    const data = Buffer.alloc(6);
    data.writeUInt16LE(0x8001, 0); // CTL
    data.writeInt16LE(1000, 2);    // PRE
    data.writeInt16LE(500, 4);     // ACC
    const result = parsePCCCReadResponse(data, addr);
    expect(result.CTL).toBe(0x8001);
    expect(result.PRE).toBe(1000);
    expect(result.ACC).toBe(500);
  });

  it("parses timer sub-element T4:0.ACC", () => {
    const addr = parsePCCCAddress("T4:0.ACC");
    const data = Buffer.alloc(2);
    data.writeInt16LE(750, 0);
    expect(parsePCCCReadResponse(data, addr)).toBe(750);
  });

  it("parses string response", () => {
    const addr = parsePCCCAddress("ST9:0");
    const data = Buffer.alloc(10);
    data.writeUInt16LE(5, 0);
    Buffer.from("Hello").copy(data, 2);
    expect(parsePCCCReadResponse(data, addr)).toBe("Hello");
  });

  it("parses long response", () => {
    const addr = parsePCCCAddress("L10:0");
    const data = Buffer.alloc(4);
    data.writeInt32LE(100000, 0);
    expect(parsePCCCReadResponse(data, addr)).toBe(100000);
  });

  it("returns null for too-short data", () => {
    const addr = parsePCCCAddress("N7:0");
    expect(parsePCCCReadResponse(Buffer.alloc(1), addr)).toBeNull();
  });
});

// ── buildCIPPcccMessage ──

describe("buildCIPPcccMessage", () => {
  it("builds valid CIP wrapper", () => {
    const data = Buffer.alloc(7);
    const msg = buildCIPPcccMessage(0x0f, 0xa2, data, 1);

    expect(msg[0]).toBe(0x4b); // Execute PCCC service
    expect(msg[1]).toBe(2);    // path size in words (4 bytes / 2)
    expect(msg[2]).toBe(0x20); // class segment
    expect(msg[3]).toBe(0x67); // PCCC Object class
    expect(msg[4]).toBe(0x24); // instance segment
    expect(msg[5]).toBe(0x01); // instance 1

    // Requester ID
    expect(msg[6]).toBe(7);           // requester ID length
    expect(msg.readUInt16LE(7)).toBe(1); // vendor ID

    // PCCC packet starts at offset 6 + 7 = 13
    const pcccStart = 6 + 7;
    expect(msg[pcccStart]).toBe(0x0f);          // CMD
    expect(msg[pcccStart + 1]).toBe(0x00);      // STS
    expect(msg.readUInt16LE(pcccStart + 2)).toBe(1); // TNS
    expect(msg[pcccStart + 4]).toBe(0xa2);      // FNC
  });

  it("includes PCCC data payload", () => {
    const data = Buffer.from([0x02, 0x07, 0x89]);
    const msg = buildCIPPcccMessage(0x0f, 0xa2, data, 5);
    // Total = 2(service+pathSize) + 4(path) + 7(reqId) + 5(pcccHeader) + 3(data) = 21
    expect(msg.length).toBe(21);
  });

  it("matches exact tcpdump wire bytes for N12:12 (TNS=0x0082)", () => {
    const readCmd = buildPCCCReadCommand(parsePCCCAddress("N12:12"), 1);
    const msg = buildCIPPcccMessage(0x0f, 0xa2, readCmd, 0x0082);
    expect(msg).toEqual(
      Buffer.from(
        "4b0220672401070100785634120f008200a2020c890c00",
        "hex"
      )
    );
  });
});

// ── parseCIPPcccReply ──

describe("parseCIPPcccReply", () => {
  it("parses exact tcpdump STS=0x10 error reply without dropping it", () => {
    const reply = Buffer.from("cb000000070100785634124f108200", "hex");
    expect(parseCIPPcccReply(reply)).toEqual({
      kind: "pccc_error",
      tns: 0x0082,
      cmd: 0x4f,
      sts: 0x10,
    });
  });

  it("parses successful read reply for N12:12 (value 1337 = 0x0539)", () => {
    const reply = Buffer.from("cb000000070100785634124f0082003905", "hex");
    const parsed = parseCIPPcccReply(reply);
    expect(parsed).toEqual({
      kind: "ok",
      tns: 0x0082,
      cmd: 0x4f,
      data: Buffer.from([0x39, 0x05]),
    });
    if (parsed.kind === "ok") {
      expect(parsePCCCReadResponse(parsed.data, parsePCCCAddress("N12:12"))).toBe(1337);
    }
  });

  it("extracts EXT_STS only when (STS & 0xF0) === 0xF0", () => {
    const f0Reply = Buffer.from("cb000000070100785634124fF0820006", "hex");
    expect(parseCIPPcccReply(f0Reply)).toEqual({
      kind: "pccc_error",
      tns: 0x0082,
      cmd: 0x4f,
      sts: 0xf0,
      extSts: 0x06,
    });

    const sts50WithExtra = Buffer.from("cb000000070100785634124f508200aa", "hex");
    const parsed50 = parseCIPPcccReply(sts50WithExtra);
    expect(parsed50).toEqual({
      kind: "pccc_error",
      tns: 0x0082,
      cmd: 0x4f,
      sts: 0x50,
    });
    expect("extSts" in parsed50).toBe(false);

    const f0Without5th = Buffer.from("cb000000070100785634124ff08200", "hex");
    const parsedF0Short = parseCIPPcccReply(f0Without5th);
    expect(parsedF0Short).toEqual({
      kind: "pccc_error",
      tns: 0x0082,
      cmd: 0x4f,
      sts: 0xf0,
    });
    expect("extSts" in parsedF0Short).toBe(false);
  });

  it("supports variable Requestor ID length (e.g. 9 bytes)", () => {
    const reply = Buffer.from("cb00000009010078563412abcd4f0034122a00", "hex");
    expect(parseCIPPcccReply(reply)).toEqual({
      kind: "ok",
      tns: 0x1234,
      cmd: 0x4f,
      data: Buffer.from([0x2a, 0x00]),
    });
  });

  it("parses CIP generalStatus !== 0 with addStatusSize=0 and addStatusSize=1", () => {
    const cipErrNoTns = Buffer.from("cb000800", "hex");
    expect(parseCIPPcccReply(cipErrNoTns)).toEqual({
      kind: "cip_error",
      service: 0xcb,
      generalStatus: 0x08,
    });

    const cipErrWithAddStatusAndTns = Buffer.from(
      "cb001f013412070100785634124f108200",
      "hex"
    );
    expect(parseCIPPcccReply(cipErrWithAddStatusAndTns)).toEqual({
      kind: "cip_error",
      service: 0xcb,
      generalStatus: 0x1f,
      tns: 0x0082,
    });
  });

  it("returns malformed for truncated or invalid replies", () => {
    expect(parseCIPPcccReply(Buffer.from("cb0000", "hex")).kind).toBe("malformed");
    expect(parseCIPPcccReply(Buffer.from("cb0000000001020304", "hex")).kind).toBe("malformed");
    expect(parseCIPPcccReply(Buffer.from("cb000000070100785634124f1082", "hex")).kind).toBe("malformed");
  });
});

// ── pcccTypeName ──

describe("pcccTypeName", () => {
  it("returns correct names", () => {
    expect(pcccTypeName(parsePCCCAddress("N7:0"))).toBe("Integer");
    expect(pcccTypeName(parsePCCCAddress("F8:0"))).toBe("Float");
    expect(pcccTypeName(parsePCCCAddress("T4:0"))).toBe("Timer");
    expect(pcccTypeName(parsePCCCAddress("B3:0"))).toBe("Bit");
    expect(pcccTypeName(parsePCCCAddress("O:0"))).toBe("Output");
    expect(pcccTypeName(parsePCCCAddress("I:0"))).toBe("Input");
    expect(pcccTypeName(parsePCCCAddress("S:0"))).toBe("Status");
    expect(pcccTypeName(parsePCCCAddress("ST9:0"))).toBe("String");
  });
});

// ── getResponseElementSize ──

describe("getResponseElementSize", () => {
  it("returns 2 for timer/counter/control sub-elements", () => {
    expect(getResponseElementSize(parsePCCCAddress("T4:0.ACC"))).toBe(2);
    expect(getResponseElementSize(parsePCCCAddress("C5:0.PRE"))).toBe(2);
    expect(getResponseElementSize(parsePCCCAddress("T4:0"))).toBe(6);
    expect(getResponseElementSize(parsePCCCAddress("F8:0"))).toBe(4);
  });
});

// ── parsePCCCAddressList ──

describe("parsePCCCAddressList", () => {
  it("returns empty array for blank input", () => {
    expect(parsePCCCAddressList("")).toEqual([]);
    expect(parsePCCCAddressList("   \n , \r\n  ")).toEqual([]);
  });

  it("parses newline- and comma-separated addresses as array", () => {
    expect(parsePCCCAddressList("N7:0\nF8:5, B3:0/5\r\nT4:0.ACC,")).toEqual([
      "N7:0",
      "F8:5",
      "B3:0/5",
      "T4:0.ACC",
    ]);
  });

  it("parses alias=address entries into an object", () => {
    expect(
      parsePCCCAddressList("cycle_count=N7:0\ntemperature=F8:5, running=B3:0/5")
    ).toEqual({
      cycle_count: "N7:0",
      temperature: "F8:5",
      running: "B3:0/5",
    });
  });

  it("uses address as key for plain entries in a mixed list", () => {
    expect(parsePCCCAddressList("cycle_count=N7:0\nB3:0/5")).toEqual({
      cycle_count: "N7:0",
      "B3:0/5": "B3:0/5",
    });
  });

  it("splits on the first '=' only", () => {
    expect(parsePCCCAddressList("a = N7:0=extra")).toEqual({
      a: "N7:0=extra",
    });
  });

  it("throws on empty alias", () => {
    expect(() => parsePCCCAddressList("=N7:0")).toThrow("Empty alias");
  });

  it("throws on empty address", () => {
    expect(() => parsePCCCAddressList("temp=")).toThrow("Empty address");
  });

  it("throws on duplicate keys in array or map", () => {
    expect(() => parsePCCCAddressList("N7:0\nN7:0")).toThrow("Duplicate key");
    expect(() => parsePCCCAddressList("temp=N7:0, temp=F8:5")).toThrow("Duplicate key");
    expect(() => parsePCCCAddressList("N7:0=F8:0, N7:0")).toThrow("Duplicate key");
  });
});

// ── normalizePCCCBatch ──

describe("normalizePCCCBatch", () => {
  it("normalizes array of strings with trimmed keys preserving case", () => {
    expect(normalizePCCCBatch([" N7:0 ", "f8:5"])).toEqual([
      { key: "N7:0", address: "N7:0" },
      { key: "f8:5", address: "f8:5" },
    ]);
  });

  it("normalizes plain object map", () => {
    expect(normalizePCCCBatch({ count: " N7:0", temp: "F8:5 " })).toEqual([
      { key: "count", address: "N7:0" },
      { key: "temp", address: "F8:5" },
    ]);
  });

  it("throws on invalid inputs", () => {
    expect(() => normalizePCCCBatch(null)).toThrow();
    expect(() => normalizePCCCBatch(undefined)).toThrow();
    expect(() => normalizePCCCBatch("N7:0")).toThrow();
    expect(() => normalizePCCCBatch(42)).toThrow();
    expect(() => normalizePCCCBatch([])).toThrow();
    expect(() => normalizePCCCBatch({})).toThrow();
    expect(() => normalizePCCCBatch(["N7:0", ""])).toThrow();
    expect(() => normalizePCCCBatch(["N7:0", 123 as any])).toThrow();
    expect(() => normalizePCCCBatch({ a: "" })).toThrow();
    expect(() => normalizePCCCBatch({ a: 123 })).toThrow();
    expect(() => normalizePCCCBatch(new Date())).toThrow();
  });
});

// ── isPcccConnectionError ──

describe("isPcccConnectionError", () => {
  it("classifies connection and timeout errors as connection-class", () => {
    expect(isPcccConnectionError(pcccError("Not connected", PCCC_ERR.CONNECTION))).toBe(true);
    expect(isPcccConnectionError(pcccError("Timeout", PCCC_ERR.TIMEOUT))).toBe(true);
  });

  it("does not classify status or plain errors as connection-class", () => {
    expect(isPcccConnectionError(pcccError("STS=0x10", PCCC_ERR.STATUS))).toBe(false);
    expect(isPcccConnectionError(new Error("Invalid PCCC address"))).toBe(false);
    expect(isPcccConnectionError(null)).toBe(false);
  });
});
