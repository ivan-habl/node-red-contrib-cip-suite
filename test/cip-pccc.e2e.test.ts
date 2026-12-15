import { spawn, ChildProcess } from "child_process";
import { EventEmitter } from "events";
import * as path from "path";
import { PCCC_ERR } from "../src/pccc-utils";

const SIM = path.join(__dirname, "..", "simulator", "server.js");
const NODES = path.join(__dirname, "..", "nodes");
const TCP_PORT = 44910;
const IO_UDP_PORT = 42210;

function startSim(): Promise<ChildProcess> {
  const proc = spawn(process.execPath, [SIM], {
    env: {
      ...process.env,
      PLC_TYPE: "micrologix",
      EIP_PORT: String(TCP_PORT),
      IO_UDP_PORT: String(IO_UDP_PORT),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise((resolve, reject) => {
    const t = setTimeout(
      () => reject(new Error("simulator did not start in time")),
      8000
    );
    proc.stdout!.on("data", (b: Buffer) => {
      if (b.toString().includes("CIP PLC Simulator")) {
        clearTimeout(t);
        resolve(proc);
      }
    });
    proc.on("error", reject);
  });
}

function stopSim(proc: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
      return resolve();
    }
    proc.once("exit", () => resolve());
    proc.kill("SIGKILL");
  });
}

function stubRED(): any {
  const RED: any = {
    nodes: {
      createNode(node: any, cfg: any) {
        node.id = cfg.id;
        node.name = cfg.name;
      },
      registerType(type: string, ctor: any) {
        RED.types[type] = ctor;
      },
      getNode: (id: string) => RED.byId[id] || null,
      eachNode: () => undefined,
    },
    log: { info() {}, warn() {}, error() {} },
    types: {} as Record<string, any>,
    byId: {} as Record<string, any>,
  };
  return RED;
}

function makeEndpoint(RED: any): Promise<any> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  require(path.join(NODES, "cip-pccc-endpoint.js"))(RED);
  const node: any = new EventEmitter();
  node.log = () => {};
  node.warn = () => {};
  node.error = () => {};
  node.status = () => {};
  RED.types["cip-pccc-endpoint"].call(node, {
    id: "ep_pccc",
    name: "micrologix-sim",
    address: "127.0.0.1",
    port: String(TCP_PORT),
    connTimeout: "2000",
    retryInterval: "500",
  });
  RED.byId["ep_pccc"] = node;

  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("PCCC endpoint connect timeout")), 5000);
    const dummyUser: any = new EventEmitter();
    dummyUser.once("pccc:connected", () => {
      clearTimeout(t);
      node.deregister(dummyUser);
      resolve(node);
    });
    dummyUser.once("pccc:error", (err: Error) => {
      clearTimeout(t);
      node.deregister(dummyUser);
      reject(err);
    });
    node.register(dummyUser);
  });
}

function makeReadNode(RED: any, config: Record<string, any> = {}) {
  if (!RED.types["cip-pccc-read"]) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require(path.join(NODES, "cip-pccc-read.js"))(RED);
  }
  const node: any = new EventEmitter();
  node.log = () => {};
  node.warn = () => {};
  node.error = () => {};
  node.status = () => {};
  node.send = () => {};
  RED.types["cip-pccc-read"].call(node, {
    id: `read_${Math.random()}`,
    name: "pccc-read",
    endpoint: "ep_pccc",
    address: "",
    count: 1,
    pollInterval: 0,
    ...config,
  });
  return {
    node,
    trigger: (msg: Record<string, any>): Promise<{ msg?: any; err?: Error }> =>
      new Promise((resolve) => {
        let outMsg: any;
        const send = (m: any) => {
          outMsg = m;
        };
        node.emit("input", msg, send, (err?: Error) => resolve({ msg: outMsg, err }));
      }),
    close: () =>
      new Promise<void>((resolve) => node.emit("close", () => resolve())),
  };
}

function makeWriteNode(RED: any, config: Record<string, any> = {}) {
  if (!RED.types["cip-pccc-write"]) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require(path.join(NODES, "cip-pccc-write.js"))(RED);
  }
  const node: any = new EventEmitter();
  node.log = () => {};
  node.warn = () => {};
  node.error = () => {};
  node.status = () => {};
  node.send = () => {};
  RED.types["cip-pccc-write"].call(node, {
    id: `write_${Math.random()}`,
    name: "pccc-write",
    endpoint: "ep_pccc",
    address: "",
    staticValue: "",
    useStaticValue: false,
    ...config,
  });
  return {
    node,
    write: (msg: Record<string, any>): Promise<any> =>
      new Promise((resolve) => {
        node.send = (out: any) => resolve(out);
        node.emit("input", msg);
      }),
    close: () =>
      new Promise<void>((resolve) => node.emit("close", () => resolve())),
  };
}

describe("CIP PCCC E2E against simulator (micrologix)", () => {
  let sim: ChildProcess;
  let RED: any;
  let endpoint: any;

  beforeAll(async () => {
    sim = await startSim();
    RED = stubRED();
    endpoint = await makeEndpoint(RED);
  }, 30000);

  afterAll(async () => {
    try {
      if (endpoint) {
        await new Promise<void>((resolve) =>
          endpoint.emit("close", () => resolve())
        );
      }
    } finally {
      await stopSim(sim);
    }
  });

  it("reads single integer, multi-element integer, float, bit (0xabcd), and batch lists/maps", async () => {
    const reader = makeReadNode(RED);

    const single = await reader.trigger({ address: "N7:1" });
    expect(single.err).toBeUndefined();
    expect(single.msg.payload).toBe(100);
    expect(single.msg.fileType).toBe("Integer");

    const multi = await reader.trigger({ address: "N7:0", count: 3 });
    expect(multi.err).toBeUndefined();
    expect(multi.msg.payload).toEqual([0, 100, 200]);

    const flt = await reader.trigger({ address: "F8:0" });
    expect(flt.err).toBeUndefined();
    expect(flt.msg.payload).toBeCloseTo(1.23, 2);

    // B3:0 is initialized to 0xabcd (> 32767) in simulator/tags.js
    const bit = await reader.trigger({ address: "B3:0/0" });
    expect(bit.err).toBeUndefined();
    expect(bit.msg.payload).toBe(true);

    const batchArr = await reader.trigger({
      addresses: ["N7:1", "F8:0", "B3:0/0"],
    });
    expect(batchArr.err).toBeUndefined();
    expect(batchArr.msg.payload["N7:1"]).toBe(100);
    expect(batchArr.msg.payload["F8:0"]).toBeCloseTo(1.23, 2);
    expect(batchArr.msg.payload["B3:0/0"]).toBe(true);

    const batchMap = await reader.trigger({
      addresses: { intVal: "N7:2", floatVal: "F8:1", bitVal: "B3:1/2" },
    });
    expect(batchMap.err).toBeUndefined();
    expect(batchMap.msg.payload.intVal).toBe(200);
    expect(batchMap.msg.payload.floatVal).toBeCloseTo(4.56, 2);
    expect(batchMap.msg.payload.bitVal).toBe(true); // 0x1234 has bit 2 = 1

    await reader.close();
  });

  it("writes scalar integer, float, bit RMW (preserving sibling bits), and extended >=255 address N7:300", async () => {
    const reader = makeReadNode(RED);
    const writer = makeWriteNode(RED);

    const wInt = await writer.write({ address: "N7:9", payload: 777 });
    expect(wInt.payload.success).toBe(true);
    const rInt = await reader.trigger({ address: "N7:9" });
    expect(rInt.msg.payload).toBe(777);

    const wFloat = await writer.write({ address: "F8:4", payload: 99.5 });
    expect(wFloat.payload.success).toBe(true);
    const rFloat = await reader.trigger({ address: "F8:4" });
    expect(rFloat.msg.payload).toBeCloseTo(99.5, 2);

    // B3:1 starts as 0x1234 (bits 2, 4, 5, 9, 12 set). Clear bit 4 -> 0x1224
    const wBit = await writer.write({ address: "B3:1/4", payload: false });
    expect(wBit.payload.success).toBe(true);

    const rBit4 = await reader.trigger({ address: "B3:1/4" });
    expect(rBit4.msg.payload).toBe(false);
    const rBit2 = await reader.trigger({ address: "B3:1/2" });
    expect(rBit2.msg.payload).toBe(true);
    const rWord = await reader.trigger({ address: "B3:1" });
    expect(rWord.msg.payload).toBe(0x1224);

    // Extended addressing (>= 255 -> 0xFF + uint16LE) through both client and simulator
    const wExt = await writer.write({ address: "N7:300", payload: 12345 });
    expect(wExt.payload.success).toBe(true);
    const rExt = await reader.trigger({ address: "N7:300" });
    expect(rExt.msg.payload).toBe(12345);

    await writer.close();
    await reader.close();
  });

  it("propagates STS=0x10 via cip-pccc-read immediately without timeout (single & batch)", async () => {
    const reader = makeReadNode(RED);

    const startSingle = Date.now();
    const single = await reader.trigger({ address: "N99:0" });
    expect(Date.now() - startSingle).toBeLessThan(1000);
    expect(single.msg).toBeUndefined();
    expect(single.err).toBeInstanceOf(Error);
    expect(single.err!.message).toBe('PCCC read "N99:0" failed: PCCC error: STS=0x10');

    // Also test extended fileNumber >= 255 (N300:0) in batch partial-failure mode
    const startBatch = Date.now();
    const batch = await reader.trigger({ addresses: ["N7:1", "N99:0", "N300:0"] });
    expect(Date.now() - startBatch).toBeLessThan(1000);
    expect(batch.err).toBeUndefined();
    expect(batch.msg.payload).toEqual({
      "N7:1": 100,
      "N99:0": null,
      "N300:0": null,
    });
    expect(batch.msg.errors).toEqual({
      "N99:0": "PCCC error: STS=0x10",
      "N300:0": "PCCC error: STS=0x10",
    });

    // Direct endpoint check preserves PCCC_ERR.STATUS code
    await expect(
      endpoint.sendPCCC(0x0f, 0xa2, Buffer.from([0x02, 99, 0x89, 0x00, 0x00]))
    ).rejects.toMatchObject({
      message: "PCCC error: STS=0x10",
      code: PCCC_ERR.STATUS,
    });

    await reader.close();
  });
});
