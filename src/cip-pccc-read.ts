/**
 * CIP PCCC Read node - reads data from SLC500/MicroLogix/PLC-5 using PCCC addresses.
 *
 * Supports single addresses (N7:0, F8:0, B3:0/5, T4:0.ACC, etc.) and heterogeneous
 * batch address lists/maps read sequentially over the single PCCC TCP session.
 * Can poll at a configurable interval or be triggered by incoming messages.
 *
 * @module cip-pccc-read
 */

import {
  parsePCCCAddress,
  buildPCCCReadCommand,
  parsePCCCReadResponse,
  pcccTypeName,
  getResponseElementSize,
  parsePCCCAddressList,
  normalizePCCCBatch,
  isPcccConnectionError,
  pcccError,
  PCCC_ERR,
  PCCC_CMD,
  PCCC_FNC,
} from "./pccc-utils";
import { PCCCAddress } from "./types";
import { STATUS, describeCipError, toCipError, withTiming } from "./utils";

module.exports = function (RED: any) {
  function CipPcccReadNode(this: any, config: any) {
    RED.nodes.createNode(this, config);
    const node = this;

    node._endpoint = RED.nodes.getNode(config.endpoint);
    node._address = config.address || "";
    node._count = parseInt(config.count, 10) || 1;
    node._pollInterval = parseInt(config.pollInterval, 10) || 0;
    node._pollTimer = null as ReturnType<typeof setInterval> | null;
    node._reading = false; // backpressure flag
    node._addresses = null as string[] | Record<string, string> | null;

    if (!node._endpoint) {
      node.status(STATUS.error("no endpoint configured"));
      return;
    }

    try {
      node._addresses = parsePCCCAddressList(config.addresses || "");
    } catch (err: any) {
      node._addresses = null;
      node.status(STATUS.error(describeCipError(err)));
      node.error(describeCipError(err));
    }

    function hasConfigBatch(): boolean {
      if (!node._addresses) return false;
      return Array.isArray(node._addresses)
        ? node._addresses.length > 0
        : Object.keys(node._addresses).length > 0;
    }

    function makeSettle(done?: any, msg?: any): (err?: Error) => void {
      return (err?: Error): void => {
        if (typeof done === "function") {
          err ? done(err) : done();
        } else if (err) {
          node.error(err.message, msg || {});
        }
      };
    }

    // ── Connection events ──

    node.on("pccc:connected", () => {
      node.status(STATUS.connected());
      if (node._pollInterval > 0) {
        node._startPolling();
      }
    });

    node.on("pccc:connecting", () => {
      node.status(STATUS.connecting());
    });

    node.on("pccc:disconnected", () => {
      node.status(STATUS.disconnected());
      node._stopPolling();
    });

    node.on("pccc:error", (err: Error) => {
      node.status(STATUS.error(describeCipError(err)));
    });

    // ── Read logic ──

    async function readOne(
      addressStr: string,
      count: number
    ): Promise<{ value: any; parsedAddr: PCCCAddress }> {
      let parsedAddr: PCCCAddress;
      try {
        parsedAddr = parsePCCCAddress(addressStr);
      } catch (err: any) {
        err._pcccParseError = true;
        throw err;
      }

      const readData = buildPCCCReadCommand(parsedAddr, count);
      const responseData = await node._endpoint.sendPCCC(
        PCCC_CMD.TYPED_LOGICAL,
        PCCC_FNC.TYPED_READ_3ADDR,
        readData
      );

      let value: any;
      if (count > 1) {
        // Parse multiple elements
        const values: any[] = [];
        const elemSize = getResponseElementSize(parsedAddr);
        for (let i = 0; i < count; i++) {
          const elemOffset = i * elemSize;
          if (elemOffset + elemSize > responseData.length) break;
          const elemBuf = responseData.slice(elemOffset, elemOffset + elemSize);
          // Create a per-element address (same type, just different element)
          const elemAddr: PCCCAddress = {
            ...parsedAddr,
            elementNumber: parsedAddr.elementNumber + i,
          };
          values.push(parsePCCCReadResponse(elemBuf, elemAddr));
        }
        value = values;
      } else {
        value = parsePCCCReadResponse(responseData, parsedAddr);
      }

      return { value, parsedAddr };
    }

    async function doSingle(
      addressStr: string,
      count: number,
      msg: any,
      send: any,
      done?: any
    ): Promise<void> {
      const settle = makeSettle(done, msg);
      if (node._reading) {
        settle();
        return;
      }
      node._reading = true;

      try {
        const { value, parsedAddr } = await readOne(addressStr, count);

        const outMsg = {
          ...msg,
          payload: value,
          address: parsedAddr.displayAddress,
          fileType: pcccTypeName(parsedAddr),
          timestamp: Date.now(),
        };
        // Remove _msgid from original msg to avoid duplicates
        delete outMsg._msgid;

        send(outMsg);
        node.status(STATUS.connected());
        settle();
      } catch (err: any) {
        const prefix = err?._pcccParseError
          ? `Invalid PCCC address "${addressStr}"`
          : `PCCC read "${addressStr}" failed`;
        node.status(STATUS.error(describeCipError(err)));
        settle(toCipError(err, prefix));
      } finally {
        node._reading = false;
      }
    }

    async function doBatch(
      addresses: unknown,
      msg: any,
      send: any,
      done?: any
    ): Promise<void> {
      const settle = makeSettle(done, msg);
      if (node._reading) {
        settle();
        return;
      }

      let entries: Array<{ key: string; address: string }>;
      try {
        entries = normalizePCCCBatch(addresses);
      } catch (err: any) {
        const cipErr = toCipError(err);
        node.status(STATUS.error(describeCipError(cipErr)));
        settle(cipErr);
        return;
      }

      node._reading = true;
      try {
        const { result, elapsed } = await withTiming(async () => {
          const payload: Record<string, any> = {};
          const errors: Record<string, string> = {};
          let errorCount = 0;

          for (const { key, address } of entries) {
            if (!node._endpoint.connected) {
              throw pcccError("Not connected", PCCC_ERR.CONNECTION);
            }
            try {
              const { value } = await readOne(address, 1);
              payload[key] = value;
            } catch (err: any) {
              if (isPcccConnectionError(err) || !node._endpoint.connected) {
                throw err;
              }
              payload[key] = null;
              errors[key] = describeCipError(err);
              errorCount++;
            }
          }

          return { payload, errors, errorCount };
        });

        const outMsg: any = {
          ...msg,
          payload: result.payload,
          addresses,
          timestamp: Date.now(),
        };
        if (result.errorCount > 0) {
          outMsg.errors = result.errors;
        } else {
          delete outMsg.errors;
        }
        delete outMsg._msgid;

        if (result.errorCount === 0) {
          node.status({
            fill: "green",
            shape: "dot",
            text: `${entries.length} read (${elapsed}ms)`,
          });
        } else {
          const okCount = entries.length - result.errorCount;
          node.status({
            fill: "yellow",
            shape: "ring",
            text: `${okCount}/${entries.length} read, ${result.errorCount} error(s)`,
          });
        }

        send(outMsg);
        settle();
      } catch (err: any) {
        node.status(STATUS.error(describeCipError(err)));
        settle(toCipError(err));
      } finally {
        node._reading = false;
      }
    }

    // ── Polling ──

    node._startPolling = function () {
      node._stopPolling();
      const hasBatch = hasConfigBatch();
      if (node._pollInterval > 0 && (hasBatch || node._address)) {
        node._pollTimer = setInterval(() => {
          if (node._endpoint.connected && !node._reading) {
            const send = node.send.bind(node);
            if (hasBatch) {
              doBatch(node._addresses, {}, send);
            } else {
              doSingle(node._address, node._count, {}, send);
            }
          }
        }, node._pollInterval);
      }
    };

    node._stopPolling = function () {
      if (node._pollTimer) {
        clearInterval(node._pollTimer);
        node._pollTimer = null;
      }
    };

    // ── Input handler ──

    node.on("input", function (msg: any, send: any, done: any) {
      send = send || node.send.bind(node);
      const settle = makeSettle(done, msg);

      if (!node._endpoint.connected) {
        node.status(STATUS.disconnected());
        settle(new Error("Not connected to PLC"));
        return;
      }

      if (msg.addresses != null) {
        doBatch(msg.addresses, msg, send, done);
        return;
      }

      if (msg.address) {
        const count = msg.count != null ? parseInt(msg.count, 10) : node._count;
        doSingle(msg.address, count, msg, send, done);
        return;
      }

      if (hasConfigBatch()) {
        doBatch(node._addresses, msg, send, done);
        return;
      }

      if (node._address) {
        const count = msg.count != null ? parseInt(msg.count, 10) : node._count;
        doSingle(node._address, count, msg, send, done);
        return;
      }

      settle(new Error("No PCCC address specified"));
    });

    // ── Lifecycle ──

    node._endpoint.register(node);

    node.on("close", function (done: () => void) {
      node._stopPolling();
      if (node._endpoint) {
        node._endpoint.deregister(node);
      }
      done();
    });
  }

  RED.nodes.registerType("cip-pccc-read", CipPcccReadNode);
};
