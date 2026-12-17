import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import * as secp from "@noble/secp256k1";
import test from "node:test";

async function loadTypeScriptModule(relativePath) {
  const entryPoint = fileURLToPath(new URL(relativePath, import.meta.url));
  const result = await build({
    entryPoints: [entryPoint],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    write: false,
  });
  const source = Buffer.from(result.outputFiles[0].contents).toString("base64");
  return import(`data:text/javascript;base64,${source}`);
}

function scriptTokens(scriptHex) {
  const script = Buffer.from(scriptHex, "hex");
  const tokens = [];
  for (let offset = 0; offset < script.length;) {
    const opcode = script[offset++];
    if (opcode <= 75) {
      tokens.push({ push: script.subarray(offset, offset + opcode) });
      offset += opcode;
    } else if (opcode === 0x4c) {
      const length = script[offset++];
      tokens.push({ push: script.subarray(offset, offset + length) });
      offset += length;
    } else if (opcode === 0x4d) {
      const length = script.readUInt16LE(offset);
      offset += 2;
      tokens.push({ push: script.subarray(offset, offset + length) });
      offset += length;
    } else {
      tokens.push({ op: opcode });
    }
  }
  return tokens;
}

const validForkIdSignature = `30440220${"11".repeat(32)}0220${"22".repeat(32)}41`;

test("BSV HTLC script requires recipient/sender signatures and the CLTV refund deadline", async () => {
  const htlc = await loadTypeScriptModule("../src/lib/htlc.ts");
  const recipientPubKey = Buffer.from(secp.getPublicKey(new Uint8Array(32).fill(1), true)).toString("hex");
  const senderPubKey = Buffer.from(secp.getPublicKey(new Uint8Array(32).fill(2), true)).toString("hex");
  const currentBlockHeight = 950_000;
  const locktimeBlocks = currentBlockHeight + 144;
  const result = htlc.buildHtlc({
    currentBlockHeight,
    locktimeBlocks,
    recipientPubKey,
    senderPubKey,
  });
  const tokens = scriptTokens(result.redeemScript);
  const opcodes = tokens.filter((token) => token.op != null).map((token) => token.op);

  assert.equal(htlc.verifySecret(result.secret, result.secretHash), true);
  assert.equal(htlc.verifySecret(`${result.secret}00`, result.secretHash), false);
  assert.equal(opcodes.filter((opcode) => opcode === 0xac).length, 2, "both branches must require CHECKSIG");
  assert.ok(opcodes.includes(0x88), "claim branch must fail on a wrong preimage");
  assert.ok(opcodes.includes(0xb1), "refund branch must enforce CLTV");
  assert.ok(opcodes.includes(0x75), "refund branch must drop the CLTV operand before signature check");
  assert.equal(Buffer.concat(tokens[4].push ? [tokens[4].push] : []).toString("hex"), recipientPubKey);
  assert.equal(Buffer.concat(tokens[10].push ? [tokens[10].push] : []).toString("hex"), senderPubKey);

  const claim = scriptTokens(htlc.buildClaimScriptSig(validForkIdSignature, result.secret, result.redeemScript));
  assert.equal(claim.length, 4);
  assert.equal(claim[0].push.toString("hex"), validForkIdSignature);
  assert.equal(claim[1].push.toString("hex"), result.secret);
  assert.deepEqual(claim[2], { op: 0x51 });

  const refund = scriptTokens(htlc.buildRefundScriptSig(validForkIdSignature, result.redeemScript));
  assert.equal(refund.length, 3, "refund must not include a bearer dummy stack item");
  assert.equal(refund[0].push.toString("hex"), validForkIdSignature);
  assert.equal(refund[1].push.length, 0, "OP_0 selects the sender refund branch");

  assert.throws(() => htlc.buildHtlc({
    currentBlockHeight,
    locktimeBlocks,
    recipientPubKey,
  }), /public key/);
  assert.throws(() => htlc.buildHtlc({
    currentBlockHeight,
    locktimeBlocks: currentBlockHeight + 1,
    recipientPubKey,
    senderPubKey,
  }), /144 blocks/);
  assert.throws(() => htlc.buildHtlc({
    currentBlockHeight,
    locktimeBlocks,
    recipientPubKey: `02${"ff".repeat(32)}`,
    senderPubKey,
  }), /valid secp256k1 point/);
});

test("BSV intent HTLC source refuses unsigned claim/refund paths", async () => {
  const intentModule = await loadTypeScriptModule("../src/lib/bsvIntentSettlement.ts");
  const claimPubKey = Buffer.from(secp.getPublicKey(new Uint8Array(32).fill(3), true)).toString("hex");
  const refundPubKey = Buffer.from(secp.getPublicKey(new Uint8Array(32).fill(4), true)).toString("hex");
  const currentBlockHeight = 1_000_000;
  const deadlineBlocks = currentBlockHeight + 144;
  const intent = {
    intentId: "intent-test",
    nonce: "nonce-test",
    userAddress: "user",
    solverAddress: "solver",
    tokenIn: "BSV",
    tokenOut: "USDT",
    amountInSat: 100_000,
    minAmountOut: "1",
    destinationChain: "1",
    destinationAddress: "0x0000000000000000000000000000000000000001",
    deadlineTs: 2_000_000_000,
    deadlineBlocks,
  };
  const settlement = intentModule.buildIntentSettlement({
    intent,
    currentBlockHeight,
    deadlineBlocks,
    claimPubKey,
    refundPubKey,
  });
  const tokens = scriptTokens(settlement.redeemScript);
  const opcodes = tokens.filter((token) => token.op != null).map((token) => token.op);
  assert.equal(opcodes.filter((opcode) => opcode === 0xac).length, 2);
  assert.ok(opcodes.includes(0xb1));
  assert.throws(() => intentModule.buildIntentSettlement({ intent, deadlineBlocks }), /verified BSV tip/);
  assert.throws(
    () => intentModule.buildIntentClaimScriptSig(settlement.intentPayload, settlement.secret, settlement.redeemScript),
    /requires a DER/,
  );
  assert.throws(
    () => intentModule.buildIntentRefundScriptSig(settlement.redeemScript),
    /requires a DER/,
  );
});
