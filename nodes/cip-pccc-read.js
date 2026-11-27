"use strict";
/**
 * CIP PCCC Read node - reads data from SLC500/MicroLogix/PLC-5 using PCCC addresses.
 *
 * Supports single addresses (N7:0, F8:0, B3:0/5, T4:0.ACC, etc.) and heterogeneous
 * batch address lists/maps read sequentially over the single PCCC TCP session.
 * Can poll at a configurable interval or be triggered by incoming messages.
 *
 * @module cip-pccc-read
 */
Object.defineProperty(exports, "__esModule", { value: true });
const pccc_utils_1 = require("./pccc-utils");
const utils_1 = require("./utils");
module.exports = function (RED) {
    function CipPcccReadNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        node._endpoint = RED.nodes.getNode(config.endpoint);
        node._address = config.address || "";
        node._count = parseInt(config.count, 10) || 1;
        node._pollInterval = parseInt(config.pollInterval, 10) || 0;
        node._pollTimer = null;
        node._reading = false; // backpressure flag
        node._addresses = null;
        if (!node._endpoint) {
            node.status(utils_1.STATUS.error("no endpoint configured"));
            return;
        }
        try {
            node._addresses = (0, pccc_utils_1.parsePCCCAddressList)(config.addresses || "");
        }
        catch (err) {
            node._addresses = null;
            node.status(utils_1.STATUS.error((0, utils_1.describeCipError)(err)));
            node.error((0, utils_1.describeCipError)(err));
        }
        function hasConfigBatch() {
            if (!node._addresses)
                return false;
            return Array.isArray(node._addresses)
                ? node._addresses.length > 0
                : Object.keys(node._addresses).length > 0;
        }
        function makeSettle(done, msg) {
            return (err) => {
                if (typeof done === "function") {
                    err ? done(err) : done();
                }
                else if (err) {
                    node.error(err.message, msg || {});
                }
            };
        }
        // ── Connection events ──
        node.on("pccc:connected", () => {
            node.status(utils_1.STATUS.connected());
            if (node._pollInterval > 0) {
                node._startPolling();
            }
        });
        node.on("pccc:connecting", () => {
            node.status(utils_1.STATUS.connecting());
        });
        node.on("pccc:disconnected", () => {
            node.status(utils_1.STATUS.disconnected());
            node._stopPolling();
        });
        node.on("pccc:error", (err) => {
            node.status(utils_1.STATUS.error((0, utils_1.describeCipError)(err)));
        });
        // ── Read logic ──
        async function readOne(addressStr, count) {
            let parsedAddr;
            try {
                parsedAddr = (0, pccc_utils_1.parsePCCCAddress)(addressStr);
            }
            catch (err) {
                err._pcccParseError = true;
                throw err;
            }
            const readData = (0, pccc_utils_1.buildPCCCReadCommand)(parsedAddr, count);
            const responseData = await node._endpoint.sendPCCC(pccc_utils_1.PCCC_CMD.TYPED_LOGICAL, pccc_utils_1.PCCC_FNC.TYPED_READ_3ADDR, readData);
            let value;
            if (count > 1) {
                // Parse multiple elements
                const values = [];
                const elemSize = (0, pccc_utils_1.getResponseElementSize)(parsedAddr);
                for (let i = 0; i < count; i++) {
                    const elemOffset = i * elemSize;
                    if (elemOffset + elemSize > responseData.length)
                        break;
                    const elemBuf = responseData.slice(elemOffset, elemOffset + elemSize);
                    // Create a per-element address (same type, just different element)
                    const elemAddr = {
                        ...parsedAddr,
                        elementNumber: parsedAddr.elementNumber + i,
                    };
                    values.push((0, pccc_utils_1.parsePCCCReadResponse)(elemBuf, elemAddr));
                }
                value = values;
            }
            else {
                value = (0, pccc_utils_1.parsePCCCReadResponse)(responseData, parsedAddr);
            }
            return { value, parsedAddr };
        }
        async function doSingle(addressStr, count, msg, send, done) {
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
                    fileType: (0, pccc_utils_1.pcccTypeName)(parsedAddr),
                    timestamp: Date.now(),
                };
                // Remove _msgid from original msg to avoid duplicates
                delete outMsg._msgid;
                send(outMsg);
                node.status(utils_1.STATUS.connected());
                settle();
            }
            catch (err) {
                const prefix = err?._pcccParseError
                    ? `Invalid PCCC address "${addressStr}"`
                    : `PCCC read "${addressStr}" failed`;
                node.status(utils_1.STATUS.error((0, utils_1.describeCipError)(err)));
                settle((0, utils_1.toCipError)(err, prefix));
            }
            finally {
                node._reading = false;
            }
        }
        async function doBatch(addresses, msg, send, done) {
            const settle = makeSettle(done, msg);
            if (node._reading) {
                settle();
                return;
            }
            let entries;
            try {
                entries = (0, pccc_utils_1.normalizePCCCBatch)(addresses);
            }
            catch (err) {
                const cipErr = (0, utils_1.toCipError)(err);
                node.status(utils_1.STATUS.error((0, utils_1.describeCipError)(cipErr)));
                settle(cipErr);
                return;
            }
            node._reading = true;
            try {
                const { result, elapsed } = await (0, utils_1.withTiming)(async () => {
                    const payload = {};
                    const errors = {};
                    let errorCount = 0;
                    for (const { key, address } of entries) {
                        if (!node._endpoint.connected) {
                            throw (0, pccc_utils_1.pcccError)("Not connected", pccc_utils_1.PCCC_ERR.CONNECTION);
                        }
                        try {
                            const { value } = await readOne(address, 1);
                            payload[key] = value;
                        }
                        catch (err) {
                            if ((0, pccc_utils_1.isPcccConnectionError)(err) || !node._endpoint.connected) {
                                throw err;
                            }
                            payload[key] = null;
                            errors[key] = (0, utils_1.describeCipError)(err);
                            errorCount++;
                        }
                    }
                    return { payload, errors, errorCount };
                });
                const outMsg = {
                    ...msg,
                    payload: result.payload,
                    addresses,
                    timestamp: Date.now(),
                };
                if (result.errorCount > 0) {
                    outMsg.errors = result.errors;
                }
                else {
                    delete outMsg.errors;
                }
                delete outMsg._msgid;
                if (result.errorCount === 0) {
                    node.status({
                        fill: "green",
                        shape: "dot",
                        text: `${entries.length} read (${elapsed}ms)`,
                    });
                }
                else {
                    const okCount = entries.length - result.errorCount;
                    node.status({
                        fill: "yellow",
                        shape: "ring",
                        text: `${okCount}/${entries.length} read, ${result.errorCount} error(s)`,
                    });
                }
                send(outMsg);
                settle();
            }
            catch (err) {
                node.status(utils_1.STATUS.error((0, utils_1.describeCipError)(err)));
                settle((0, utils_1.toCipError)(err));
            }
            finally {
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
                        }
                        else {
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
        node.on("input", function (msg, send, done) {
            send = send || node.send.bind(node);
            const settle = makeSettle(done, msg);
            if (!node._endpoint.connected) {
                node.status(utils_1.STATUS.disconnected());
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
        node.on("close", function (done) {
            node._stopPolling();
            if (node._endpoint) {
                node._endpoint.deregister(node);
            }
            done();
        });
    }
    RED.nodes.registerType("cip-pccc-read", CipPcccReadNode);
};
//# sourceMappingURL=cip-pccc-read.js.map