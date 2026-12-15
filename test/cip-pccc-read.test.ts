import { EventEmitter } from "events";
import { decodePCCCThreeAddrHeader, PCCC_ERR, pcccError } from "../src/pccc-utils";
import { PCCCFileType } from "../src/types";

let pcccReadCtor: any;
let pcccEndpointCtor: any;
const endpoints: Record<string, any> = {};

function loadModules() {
  const RED: any = {
    nodes: {
      createNode(node: any, cfg: any) {
        node.id = cfg.id;
        node.name = cfg.name;
      },
      registerType(type: string, ctor: any) {
        if (type === "cip-pccc-read") pcccReadCtor = ctor;
        if (type === "cip-pccc-endpoint") pcccEndpointCtor = ctor;
      },
      getNode: (id: string) => endpoints[id] || null,
    },
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  };
  jest.isolateModules(() => {
    require("../src/cip-pccc-read")(RED);
    require("../src/cip-pccc-endpoint")(RED);
  });
}

function encodeCannedResponse(data: Buffer): Buffer {
  const {
    byteSize: byteCount,
    fileNumber: fileNum,
    fileType,
    elementNumber: elemNum,
    subElement: subElem,
  } = decodePCCCThreeAddrHeader(data);

  if (fileType === PCCCFileType.INTEGER) {
    const count = Math.max(1, byteCount / 2);
    const buf = Buffer.alloc(count * 2);
    for (let i = 0; i < count; i++) {
      buf.writeInt16LE(100 + fileNum + elemNum + i, i * 2);
    }
    return buf;
  }
  if (fileType === PCCCFileType.FLOAT) {
    const buf = Buffer.alloc(4);
    buf.writeFloatLE(23.5, 0);
    return buf;
  }
  if (fileType === PCCCFileType.BIT) {
    const buf = Buffer.alloc(2);
    buf.writeInt16LE(0x0020, 0); // bit 5 set
    return buf;
  }
  if (fileType === PCCCFileType.TIMER && subElem === 2) {
    const buf = Buffer.alloc(2);
    buf.writeInt16LE(500, 0);
    return buf;
  }
  if (fileType === PCCCFileType.COUNTER && subElem === 2) {
    const buf = Buffer.alloc(2);
    buf.writeInt16LE(42, 0);
    return buf;
  }
  return Buffer.alloc(byteCount);
}

function makeEndpoint(sendImpl?: jest.Mock) {
  const ep: any = {
    id: "ep1",
    name: "SLC",
    connected: true,
    register: jest.fn(),
    deregister: jest.fn(),
    sendPCCC: sendImpl || jest.fn((_cmd, _fnc, data: Buffer) => Promise.resolve(encodeCannedResponse(data))),
  };
  endpoints.ep1 = ep;
  return ep;
}

function makeReadNode(config: Record<string, any> = {}, sendImpl?: jest.Mock) {
  const ep = makeEndpoint(sendImpl);
  const node: any = new EventEmitter();
  node.log = jest.fn();
  node.warn = jest.fn();
  node.error = jest.fn();
  node.status = jest.fn();
  node.send = jest.fn();
  pcccReadCtor.call(node, {
    id: "pccc1",
    name: "p",
    endpoint: "ep1",
    address: "N7:0",
    count: 1,
    pollInterval: 0,
    ...config,
  });
  return { node, ep };
}

function trigger(node: any, msg: any): Promise<Error | undefined> {
  return new Promise((resolve) => {
    node.emit("input", msg, node.send, (err?: Error) => resolve(err));
  });
}

beforeAll(() => loadModules());

beforeEach(() => {
  for (const k of Object.keys(endpoints)) delete endpoints[k];
});

describe("single mode compatibility", () => {
  it("reads single scalar via config address with exact output shape", async () => {
    const { node } = makeReadNode({ address: "N7:0" });
    const err = await trigger(node, { _msgid: "id-1", topic: "plc/n7" });

    expect(err).toBeUndefined();
    expect(node.send).toHaveBeenCalledTimes(1);
    const out = node.send.mock.calls[0][0];
    expect(out).toEqual({
      payload: 107,
      address: "N7:0",
      fileType: "Integer",
      timestamp: expect.any(Number),
      topic: "plc/n7",
    });
    expect(out._msgid).toBeUndefined();
  });

  it("reads multi-element count=3 via msg.count", async () => {
    const { node } = makeReadNode({ address: "N7:0" });
    const err = await trigger(node, { count: 3 });

    expect(err).toBeUndefined();
    const out = node.send.mock.calls[0][0];
    expect(out.payload).toEqual([107, 108, 109]);
    expect(out.address).toBe("N7:0");
    expect(out.fileType).toBe("Integer");
  });

  it("reports single-mode parse and PLC errors through done(err) with unchanged message text", async () => {
    const { node } = makeReadNode({ address: "INVALID" });
    const err1 = await trigger(node, {});
    expect(err1).toBeInstanceOf(Error);
    expect(err1!.message).toContain('Invalid PCCC address "INVALID"');
    expect(node.send).not.toHaveBeenCalled();

    const failSend = jest.fn(() => Promise.reject(pcccError("PCCC error: STS=0x10", PCCC_ERR.STATUS)));
    const { node: node2 } = makeReadNode({ address: "N7:0" }, failSend);
    const err2 = await trigger(node2, {});
    expect(err2).toBeInstanceOf(Error);
    expect(err2!.message).toBe('PCCC read "N7:0" failed: PCCC error: STS=0x10');
    expect(node2.send).not.toHaveBeenCalled();
  });
});

describe("batch array mode", () => {
  it("reads heterogeneous addresses sequentially and preserves msg properties", async () => {
    const deferreds: Array<{ resolve: (b: Buffer) => void; data: Buffer }> = [];
    let activeCalls = 0;
    let maxConcurrent = 0;

    const sendPCCC = jest.fn((_cmd: number, _fnc: number, data: Buffer) => {
      activeCalls++;
      maxConcurrent = Math.max(maxConcurrent, activeCalls);
      return new Promise<Buffer>((resolve) => {
        deferreds.push({
          resolve: (buf: Buffer) => {
            activeCalls--;
            resolve(buf);
          },
          data,
        });
      });
    });

    const { node } = makeReadNode({}, sendPCCC);
    const addresses = ["N7:0", "F8:5", "B3:0/5", "T4:0.ACC", "C5:0.ACC"];
    const donePromise = trigger(node, { _msgid: "orig", topic: "line1", addresses, count: 5 });

    // Only the first request must be in flight before it resolves
    await Promise.resolve();
    expect(sendPCCC).toHaveBeenCalledTimes(1);
    expect(maxConcurrent).toBe(1);

    for (let i = 0; i < addresses.length; i++) {
      // Wait for microtask that dispatches call i
      while (deferreds.length <= i) {
        await Promise.resolve();
      }
      expect(sendPCCC).toHaveBeenCalledTimes(i + 1);
      deferreds[i].resolve(encodeCannedResponse(deferreds[i].data));
    }

    const err = await donePromise;
    expect(err).toBeUndefined();
    expect(maxConcurrent).toBe(1);
    expect(node.send).toHaveBeenCalledTimes(1);

    const out = node.send.mock.calls[0][0];
    expect(out._msgid).toBeUndefined();
    expect(out.topic).toBe("line1");
    expect(out.addresses).toEqual(addresses);
    expect(out.errors).toBeUndefined();
    expect(out.timestamp).toEqual(expect.any(Number));
    expect(out.payload["N7:0"]).toBe(107);
    expect(out.payload["F8:5"]).toBeCloseTo(23.5, 2);
    expect(out.payload["B3:0/5"]).toBe(true);
    expect(out.payload["T4:0.ACC"]).toBe(500);
    expect(out.payload["C5:0.ACC"]).toBe(42);
    // msg.count=5 was ignored in batch mode (each request asked for single element bytes)
    expect(sendPCCC.mock.calls[0][2][0]).toBe(2);
  });
});

describe("batch alias map mode", () => {
  it("reads msg.addresses alias map and outputs alias keys", async () => {
    const { node } = makeReadNode();
    const map = { cycle_count: "N7:0", temperature: "F8:5", running: "B3:0/5" };
    const err = await trigger(node, { addresses: map });

    expect(err).toBeUndefined();
    const out = node.send.mock.calls[0][0];
    expect(out.addresses).toEqual(map);
    expect(out.payload.cycle_count).toBe(107);
    expect(out.payload.temperature).toBeCloseTo(23.5, 2);
    expect(out.payload.running).toBe(true);
    expect(out.errors).toBeUndefined();
  });

  it("supports mixed alias and plain entries in config.addresses", async () => {
    const { node } = makeReadNode({
      addresses: "cycle_count=N7:0\nB3:0/5",
    });
    const err = await trigger(node, {});

    expect(err).toBeUndefined();
    const out = node.send.mock.calls[0][0];
    expect(out.payload).toEqual({
      cycle_count: 107,
      "B3:0/5": true,
    });
    expect(out.addresses).toEqual({
      cycle_count: "N7:0",
      "B3:0/5": "B3:0/5",
    });
  });

  it("rejects invalid msg.addresses via done(err) without calling sendPCCC", async () => {
    const { node, ep } = makeReadNode();
    const err = await trigger(node, { addresses: [] });

    expect(err).toBeInstanceOf(Error);
    expect(ep.sendPCCC).not.toHaveBeenCalled();
    expect(node.send).not.toHaveBeenCalled();
  });
});

describe("backpressure", () => {
  it("drops a second trigger while batch is in flight with done() and no output", async () => {
    let releaseFirst!: (b: Buffer) => void;
    const sendPCCC = jest.fn(
      (_cmd, _fnc, _data) =>
        new Promise<Buffer>((resolve) => {
          releaseFirst = resolve;
        })
    );
    const { node } = makeReadNode({}, sendPCCC);

    const p1 = trigger(node, { addresses: ["N7:0"] });
    await Promise.resolve();
    expect(sendPCCC).toHaveBeenCalledTimes(1);

    const p2 = trigger(node, { addresses: ["F8:5"] });
    const err2 = await p2;
    expect(err2).toBeUndefined();
    expect(sendPCCC).toHaveBeenCalledTimes(1);
    expect(node.send).not.toHaveBeenCalled();

    const buf = Buffer.alloc(2);
    buf.writeInt16LE(123, 0);
    releaseFirst(buf);

    const err1 = await p1;
    expect(err1).toBeUndefined();
    expect(node.send).toHaveBeenCalledTimes(1);
  });
});

describe("partial failure vs fail-fast", () => {
  it("collects per-address errors (invalid syntax and PCCC_STATUS) while reading valid entries", async () => {
    const sendPCCC = jest.fn((_cmd: number, _fnc: number, data: Buffer) => {
      const fileNum = data[1];
      if (fileNum === 9) {
        return Promise.reject(pcccError("PCCC error: STS=0x10", PCCC_ERR.STATUS));
      }
      return Promise.resolve(encodeCannedResponse(data));
    });

    const { node } = makeReadNode({}, sendPCCC);
    const err = await trigger(node, {
      addresses: {
        ok1: "N7:0",
        badSyntax: "INVALID",
        plcErr: "N9:0",
        ok2: "B3:0/5",
      },
    });

    expect(err).toBeUndefined();
    expect(sendPCCC).toHaveBeenCalledTimes(3); // INVALID never hit the wire
    expect(node.send).toHaveBeenCalledTimes(1);

    const out = node.send.mock.calls[0][0];
    expect(out.payload).toEqual({
      ok1: 107,
      badSyntax: null,
      plcErr: null,
      ok2: true,
    });
    expect(out.errors).toEqual({
      badSyntax: expect.stringContaining("Invalid PCCC address"),
      plcErr: "PCCC error: STS=0x10",
    });
    const lastStatus = node.status.mock.calls[node.status.mock.calls.length - 1][0];
    expect(lastStatus.fill).toBe("yellow");
    expect(lastStatus.shape).toBe("ring");
    expect(lastStatus.text).toBe("2/4 read, 2 error(s)");
  });

  it.each([
    ["PCCC_CONNECTION", pcccError("Connection lost", PCCC_ERR.CONNECTION)],
    ["PCCC_TIMEOUT", pcccError("PCCC request timeout (TNS=2)", PCCC_ERR.TIMEOUT)],
  ])("fails fast on %s, emits no message, sets red status, and resets _reading", async (_label, fatalErr) => {
    let call = 0;
    const sendPCCC = jest.fn((_cmd: number, _fnc: number, data: Buffer) => {
      call++;
      if (call === 2) {
        return Promise.reject(fatalErr);
      }
      return Promise.resolve(encodeCannedResponse(data));
    });

    const { node } = makeReadNode({}, sendPCCC);
    const err = await trigger(node, { addresses: ["N7:0", "N7:1", "N7:2"] });

    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toBe(fatalErr.message);
    expect(sendPCCC).toHaveBeenCalledTimes(2); // did not attempt N7:2
    expect(node.send).not.toHaveBeenCalled();
    expect(node._reading).toBe(false);

    const lastStatus = node.status.mock.calls[node.status.mock.calls.length - 1][0];
    expect(lastStatus.fill).toBe("red");
    expect(lastStatus.text).toBe(fatalErr.message);

    // Subsequent trigger works normally
    const errNext = await trigger(node, { addresses: ["N7:0"] });
    expect(errNext).toBeUndefined();
    expect(node.send).toHaveBeenCalledTimes(1);
  });

  it("fails fast if endpoint becomes disconnected after an error", async () => {
    const { node, ep } = makeReadNode({}, jest.fn((_c, _f, data: Buffer) => {
      const hdr = decodePCCCThreeAddrHeader(data);
      if (hdr.fileNumber === 7 && hdr.elementNumber === 1) {
        ep.connected = false;
        return Promise.reject(pcccError("PCCC error: STS=0x10", PCCC_ERR.STATUS));
      }
      return Promise.resolve(encodeCannedResponse(data));
    }));

    const err = await trigger(node, { addresses: ["N7:0", "N7:1", "N7:2"] });
    expect(err).toBeInstanceOf(Error);
    expect(ep.sendPCCC).toHaveBeenCalledTimes(2);
    expect(node.send).not.toHaveBeenCalled();
    expect(node._reading).toBe(false);
  });
});

describe("precedence", () => {
  it("uses single output format when msg.address overrides config addresses", async () => {
    const { node } = makeReadNode({ addresses: "N7:0\nF8:5" });
    const err = await trigger(node, { address: "B3:0/5" });

    expect(err).toBeUndefined();
    const out = node.send.mock.calls[0][0];
    expect(out.payload).toBe(true);
    expect(out.address).toBe("B3:0/5");
    expect(out.fileType).toBe("Bit");
    expect(out.addresses).toBeUndefined();
  });
});

describe("polling with config addresses", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  async function flushMicrotasks(n = 20) {
    for (let i = 0; i < n; i++) await Promise.resolve();
  }

  it("polls batch on interval and skips ticks while a batch is in flight", async () => {
    let pendingResolve: ((b: Buffer) => void) | null = null;
    let blockNext = false;

    const sendPCCC = jest.fn((_cmd: number, _fnc: number, data: Buffer) => {
      if (blockNext) {
        return new Promise<Buffer>((resolve) => {
          pendingResolve = resolve;
        });
      }
      return Promise.resolve(encodeCannedResponse(data));
    });

    const { node } = makeReadNode(
      { addresses: "count=N7:0\ntemp=F8:5", pollInterval: 1000 },
      sendPCCC
    );

    node.emit("pccc:connected");

    // Tick 1: completes normally
    jest.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(node.send).toHaveBeenCalledTimes(1);
    expect(node.send.mock.calls[0][0].payload).toEqual({
      count: 107,
      temp: expect.closeTo(23.5, 2),
    });

    // Tick 2: stall on first read, tick 3 must be skipped
    blockNext = true;
    jest.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(sendPCCC).toHaveBeenCalledTimes(3); // 2 from tick1 + 1 from tick2

    jest.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(sendPCCC).toHaveBeenCalledTimes(3); // tick 3 skipped due to backpressure

    // Unblock tick 2
    blockNext = false;
    const intBuf = Buffer.alloc(2);
    intBuf.writeInt16LE(200, 0);
    pendingResolve!(intBuf);
    await flushMicrotasks();
    expect(node.send).toHaveBeenCalledTimes(2);
    expect(node.send.mock.calls[1][0].payload.count).toBe(200);

    node.emit("pccc:disconnected");
  });
});

describe("cip-pccc-endpoint error codes", () => {
  it("rejects sendPCCC when not connected with PCCC_CONNECTION", async () => {
    const epNode: any = new EventEmitter();
    epNode.log = jest.fn();
    epNode.warn = jest.fn();
    epNode.error = jest.fn();
    pcccEndpointCtor.call(epNode, {
      id: "ep_real",
      name: "ep",
      address: "127.0.0.1",
      port: "44818",
      connTimeout: "500",
      retryInterval: "5000",
    });

    await expect(epNode.sendPCCC(0x0f, 0xa2, Buffer.alloc(5))).rejects.toMatchObject({
      message: "Not connected",
      code: PCCC_ERR.CONNECTION,
    });
  });

  it("rejects immediately with PCCC_STATUS on raw tcpdump STS=0x10 reply instead of timing out", async () => {
    const epNode: any = new EventEmitter();
    epNode.log = jest.fn();
    epNode.warn = jest.fn();
    epNode.error = jest.fn();
    pcccEndpointCtor.call(epNode, {
      id: "ep_real",
      name: "ep",
      address: "127.0.0.1",
      port: "44818",
      connTimeout: "3000",
      retryInterval: "5000",
    });

    epNode.connected = true;
    epNode._sessionHandle = 1;
    epNode._tns = 0x0081; // nextTNS() -> 0x0082
    epNode._socket = { write: jest.fn() };

    const promise = epNode.sendPCCC(
      0x0f,
      0xa2,
      Buffer.from([0x02, 0x0c, 0x89, 0x0c, 0x00])
    );

    expect(epNode._socket.write).toHaveBeenCalledTimes(1);
    const written: Buffer = epNode._socket.write.mock.calls[0][0];
    // 24-byte ENIP header + 16-byte SendRRData CPF header = 40 bytes before CIP ExecutePCCC payload
    expect(written.slice(40)).toEqual(
      Buffer.from("4b0220672401070100785634120f008200a2020c890c00", "hex")
    );

    epNode._handleCIPReply(
      Buffer.from("cb000000070100785634124f108200", "hex")
    );

    await expect(promise).rejects.toMatchObject({
      message: "PCCC error: STS=0x10",
      code: PCCC_ERR.STATUS,
    });
  });

  it("formats EXT_STS when STS=0xF0 includes 5th byte and omits it when absent", async () => {
    const epNode: any = new EventEmitter();
    epNode.log = jest.fn();
    epNode.warn = jest.fn();
    epNode.error = jest.fn();
    pcccEndpointCtor.call(epNode, {
      id: "ep_real",
      name: "ep",
      address: "127.0.0.1",
      port: "44818",
      connTimeout: "3000",
      retryInterval: "5000",
    });
    epNode.connected = true;
    epNode._sessionHandle = 1;
    epNode._tns = 0x0081;
    epNode._socket = { write: jest.fn() };

    const p1 = epNode.sendPCCC(0x0f, 0xa2, Buffer.from([0x02, 0x0c, 0x89, 0x0c, 0x00]));
    epNode._handleCIPReply(Buffer.from("cb000000070100785634124ff0820006", "hex"));
    await expect(p1).rejects.toMatchObject({
      message: "PCCC error: STS=0xf0 EXT_STS=0x6",
      code: PCCC_ERR.STATUS,
    });

    const p2 = epNode.sendPCCC(0x0f, 0xa2, Buffer.from([0x02, 0x0c, 0x89, 0x0c, 0x00]));
    epNode._handleCIPReply(Buffer.from("cb000000070100785634124ff08300", "hex"));
    await expect(p2).rejects.toMatchObject({
      message: "PCCC error: STS=0xf0",
      code: PCCC_ERR.STATUS,
    });
  });

  it("handles cip_error by TNS, ignores unknown TNS without rejecting oldest, and falls back when TNS missing", async () => {
    const epNode: any = new EventEmitter();
    epNode.log = jest.fn();
    epNode.warn = jest.fn();
    epNode.error = jest.fn();
    pcccEndpointCtor.call(epNode, {
      id: "ep_real",
      name: "ep",
      address: "127.0.0.1",
      port: "44818",
      connTimeout: "3000",
      retryInterval: "5000",
    });
    epNode.connected = true;
    epNode._sessionHandle = 1;
    epNode._tns = 0x0080;
    epNode._socket = { write: jest.fn() };

    // Request 1 -> TNS=0x0081, Request 2 -> TNS=0x0082
    const p1 = epNode.sendPCCC(0x0f, 0xa2, Buffer.from([0x02, 0x0c, 0x89, 0x0c, 0x00]));
    const p2 = epNode.sendPCCC(0x0f, 0xa2, Buffer.from([0x02, 0x0c, 0x89, 0x0d, 0x00]));

    // Unknown TNS=0x0099 must NOT reject p1 or p2
    epNode._handleCIPReply(
      Buffer.from("cb001f013412070100785634124f109900", "hex")
    );
    expect(epNode.warn).toHaveBeenCalledWith("Received CIP error for unknown TNS 153");
    expect(epNode._pendingRequests.size).toBe(2);

    // Matching TNS=0x0082 rejects only p2, leaving p1 intact
    epNode._handleCIPReply(
      Buffer.from("cb001f013412070100785634124f108200", "hex")
    );
    await expect(p2).rejects.toMatchObject({
      message: "CIP error: service=0x4b status=0x1f",
      code: PCCC_ERR.STATUS,
    });
    expect(epNode._pendingRequests.size).toBe(1);

    // CIP error without TNS falls back to _rejectOldest (rejects p1)
    epNode._handleCIPReply(Buffer.from("cb000800", "hex"));
    await expect(p1).rejects.toMatchObject({
      message: "CIP error: service=0x4b status=0x8",
      code: PCCC_ERR.STATUS,
    });
    expect(epNode._pendingRequests.size).toBe(0);
  });

  it("resolves with payload data on raw tcpdump-style success reply and warns on malformed", async () => {
    const epNode: any = new EventEmitter();
    epNode.log = jest.fn();
    epNode.warn = jest.fn();
    epNode.error = jest.fn();
    pcccEndpointCtor.call(epNode, {
      id: "ep_real",
      name: "ep",
      address: "127.0.0.1",
      port: "44818",
      connTimeout: "3000",
      retryInterval: "5000",
    });

    epNode.connected = true;
    epNode._sessionHandle = 1;
    epNode._tns = 0x0081;
    epNode._socket = { write: jest.fn() };

    const promise = epNode.sendPCCC(
      0x0f,
      0xa2,
      Buffer.from([0x02, 0x0c, 0x89, 0x0c, 0x00])
    );

    epNode._handleCIPReply(
      Buffer.from("cb000000070100785634124f0082003905", "hex")
    );

    await expect(promise).resolves.toEqual(Buffer.from([0x39, 0x05]));

    epNode._handleCIPReply(Buffer.from("cb0000", "hex"));
    expect(epNode.warn).toHaveBeenCalledWith(expect.stringContaining("Malformed CIP PCCC reply"));
  });
});
