import { decodeFunctionData, encodeFunctionData, formatUnits, hexToBytes, isAddress, isHex } from "viem";

const TOKEN_ABI = [
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "transferFrom", stateMutability: "nonpayable", inputs: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "setApprovalForAll", stateMutability: "nonpayable", inputs: [{ name: "operator", type: "address" }, { name: "approved", type: "bool" }], outputs: [] },
];

function parseChainId(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value !== "string") return null;
  const match = /^(?:eip155:)?(0x[0-9a-f]+|[0-9]+)$/i.exec(value);
  if (!match) return null;
  const result = Number(match[1].startsWith("0x") ? BigInt(match[1]) : match[1]);
  return Number.isSafeInteger(result) && result > 0 ? result : null;
}

const MAX_REVIEW_PAYLOAD_CHARS = 100_000;
const MAX_UINT256 = (1n << 256n) - 1n;

function consumeBudget(budget, amount) {
  budget.remaining -= amount;
  if (budget.remaining < 0) throw new Error("Wallet request is too large to review safely.");
}

function canonicalize(value, budget, depth = 0) {
  if (depth > 20) throw new Error("Wallet request is too deeply nested.");
  if (value === null || typeof value !== "object") {
    if (value === undefined) {
      consumeBudget(budget, "undefined".length);
      return "undefined";
    }
    if (typeof value === "bigint" || typeof value === "function" || typeof value === "symbol") {
      throw new Error("Wallet request contains data that cannot be safely reviewed.");
    }
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new Error("Wallet request contains an invalid number.");
    }
    if (typeof value === "string" && value.length > budget.remaining) {
      throw new Error("Wallet request is too large to review safely.");
    }
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new Error("Wallet request contains unsupported data.");
    consumeBudget(budget, serialized.length);
    return serialized;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_REVIEW_PAYLOAD_CHARS) throw new Error("Wallet request is too large to review safely.");
    const parts = [];
    for (const item of value) parts.push(canonicalize(item, budget, depth + 1));
    consumeBudget(budget, Math.max(0, parts.length - 1) + 2);
    return `[${parts.join(",")}]`;
  }
  const keys = Object.keys(value);
  if (keys.length > MAX_REVIEW_PAYLOAD_CHARS) throw new Error("Wallet request is too large to review safely.");
  keys.sort();
  const parts = [];
  for (const key of keys) {
    const serializedKey = JSON.stringify(key);
    consumeBudget(budget, serializedKey.length + 1);
    parts.push(`${serializedKey}:${canonicalize(value[key], budget, depth + 1)}`);
  }
  consumeBudget(budget, Math.max(0, parts.length - 1) + 2);
  return `{${parts.join(",")}}`;
}

export function walletRequestFingerprint(method, params, chainId) {
  return canonicalize({ method, params, chainId }, { remaining: MAX_REVIEW_PAYLOAD_CHARS });
}

function invalid(title, warning) {
  return { valid: false, title, risk: "high", warning, items: [] };
}

function bounded(value, max = 700) {
  const normalized = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "�");
  return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized;
}

function displayMessage(message) {
  if (!isHex(message) || message.length < 4) return bounded(message, 700);
  try {
    const decoded = new TextDecoder().decode(hexToBytes(message));
    const readable = decoded.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "�");
    return readable.trim() ? bounded(readable, 700) : bounded(message, 700);
  } catch {
    return bounded(message, 700);
  }
}

function safeJson(value, max = 2_000) {
  try {
    const text = JSON.stringify(value, null, 2);
    if (typeof text !== "string") return "[unavailable]";
    return bounded(text, max);
  } catch {
    return "[unavailable]";
  }
}

function parseUnsignedQuantity(value) {
  if (typeof value === "bigint") return value >= 0n && value <= MAX_UINT256 ? value : null;
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  }
  if (typeof value !== "string" || value.length === 0) return null;
  if (/^0x[0-9a-f]{1,64}$/i.test(value)) {
    const parsed = BigInt(value);
    return parsed <= MAX_UINT256 ? parsed : null;
  }
  if (/^[0-9]{1,78}$/.test(value)) {
    const parsed = BigInt(value);
    return parsed <= MAX_UINT256 ? parsed : null;
  }
  return null;
}

function optionalTxQuantity(tx, name, alias) {
  const primary = tx[name];
  const alternate = alias ? tx[alias] : undefined;
  if (primary === undefined && alternate === undefined) return { valid: true, value: null };
  const parsedPrimary = primary === undefined ? null : parseUnsignedQuantity(primary);
  const parsedAlternate = alternate === undefined ? null : parseUnsignedQuantity(alternate);
  if ((primary !== undefined && parsedPrimary === null) ||
      (alternate !== undefined && parsedAlternate === null) ||
      (parsedPrimary !== null && parsedAlternate !== null && parsedPrimary !== parsedAlternate)) {
    return { valid: false, value: null };
  }
  return { valid: true, value: parsedPrimary ?? parsedAlternate };
}

export function createWalletRequestReview(method, params, expectedAccount, expectedChainId) {
  try {
    walletRequestFingerprint(method, params, expectedChainId);
  } catch (error) {
    return invalid(
      "Wallet request cannot be reviewed",
      error instanceof Error ? error.message : "The request exceeds the safe review limit.",
    );
  }
  const activeChain = parseChainId(expectedChainId);
  if (!isAddress(expectedAccount) || !activeChain || !Array.isArray(params)) {
    return invalid("Invalid wallet context", "The active account or network could not be verified.");
  }

  if (method === "personal_sign") {
    if (params.length !== 2) return invalid("Malformed message-signing request", "personal_sign must contain exactly one message and one signer.");
    const signer = params.find((value) => typeof value === "string" && isAddress(value));
    const message = params.find((value) => value !== signer);
    if (typeof signer !== "string" || signer.toLowerCase() !== expectedAccount.toLowerCase() || typeof message !== "string") {
      return invalid("Signer mismatch", "The request does not identify the connected wallet as its signer.");
    }
    if (message.length > 32_768) return invalid("Message is too large", "The message exceeds the safe review limit.");
    return {
      valid: true,
      title: "Sign message",
      risk: "medium",
      warning: "Signing a message does not send a transaction, but it can authorize actions on other sites.",
      items: [
        { label: "Signer", value: expectedAccount },
        { label: "Network", value: `EVM chain ${activeChain}` },
        { label: "Message", value: displayMessage(message) },
      ],
    };
  }

  if (method === "eth_signTypedData_v4") {
    if (params.length !== 2) return invalid("Malformed typed-data request", "Typed-data signing must contain exactly one payload and one signer.");
    const signer = params.find((value) => typeof value === "string" && isAddress(value));
    const payload = params.find((value) => value !== signer);
    if (typeof signer !== "string" || signer.toLowerCase() !== expectedAccount.toLowerCase()) {
      return invalid("Signer mismatch", "The typed-data request does not identify the connected wallet.");
    }
    let typed;
    try {
      typed = (typeof payload === "string" ? JSON.parse(payload) : payload);
    } catch {
      return invalid("Malformed typed-data request", "The typed-data payload is not valid JSON.");
    }
    if (!typed || typeof typed !== "object" || !typed.domain || typeof typed.domain !== "object" || !typed.message || typeof typed.message !== "object") {
      return invalid("Malformed typed-data request", "The request must include a domain and a message.");
    }
    if (typeof typed.primaryType !== "string" || !typed.types ||
        typeof typed.types !== "object" || !Array.isArray(typed.types[typed.primaryType])) {
      return invalid("Malformed typed-data request", "The request must include a declared primary type.");
    }
    const domain = typed.domain;
    const typedChain = domain.chainId === undefined ? null : parseChainId(domain.chainId);
    if (domain.chainId !== undefined && !typedChain) return invalid("Invalid typed-data chain", "The message domain contains an invalid chain ID.");
    if (typedChain && typedChain !== activeChain) return invalid("Typed-data chain mismatch", "The message domain does not match the active network.");
    if (domain.verifyingContract !== undefined &&
      (typeof domain.verifyingContract !== "string" || !isAddress(domain.verifyingContract))) {
      return invalid("Invalid typed-data contract", "The verifying contract is not a valid address.");
    }
    const domainSummary = safeJson(domain, 1_200);
    const typesSummary = safeJson(typed.types, 3_000);
    const messageSummary = safeJson(typed.message, 6_000);
    if (domainSummary.length > 1_200 || typesSummary.length > 3_000 || messageSummary.length > 6_000) {
      return invalid("Typed-data request is too large", "The complete signing details exceed the safe review limit.");
    }
    return {
      valid: true,
      title: "Sign typed data",
      risk: "high",
      warning: "Typed data can authorize orders, permits, or other actions without an on-chain transaction.",
      items: [
        { label: "Signer", value: expectedAccount },
        { label: "Network", value: `EVM chain ${activeChain}` },
        { label: "Domain", value: domainSummary },
        { label: "Primary type", value: bounded(typed.primaryType, 100) },
        { label: "Type definitions", value: typesSummary },
        { label: "Message", value: messageSummary },
      ],
    };
  }

  if (method === "eth_sendTransaction") {
    if (params.length !== 1 || !params[0] || typeof params[0] !== "object" || Array.isArray(params[0])) {
      return invalid("Malformed transaction request", "Only one structured transaction can be reviewed at a time.");
    }
    const tx = params[0];
    if (typeof tx.from !== "string" || !isAddress(tx.from) || tx.from.toLowerCase() !== expectedAccount.toLowerCase()) {
      return invalid("Signer mismatch", "The transaction sender does not match the connected wallet.");
    }
    const txChain = tx.chainId === undefined ? activeChain : parseChainId(tx.chainId);
    if (!txChain || txChain !== activeChain) return invalid("Network mismatch", "The transaction targets a different or invalid network.");
    if (tx.to !== undefined && (typeof tx.to !== "string" || !isAddress(tx.to))) {
      return invalid("Invalid transaction target", "The destination is not a valid address.");
    }
    const data = typeof tx.data === "string" ? tx.data : typeof tx.input === "string" ? tx.input : "0x";
    if (!isHex(data) || !/^0x(?:[0-9a-f]{2})*$/i.test(data) || data.length > 65_538) {
      return invalid("Invalid transaction data", "The transaction data is malformed or too large to review.");
    }
    const value = tx.value === undefined ? 0n : parseUnsignedQuantity(tx.value);
    if (value === null) return invalid("Invalid transaction value", "The native-token amount is malformed or exceeds uint256.");
    const gas = optionalTxQuantity(tx, "gas", "gasLimit");
    const gasPrice = optionalTxQuantity(tx, "gasPrice");
    const maxFee = optionalTxQuantity(tx, "maxFeePerGas");
    const priorityFee = optionalTxQuantity(tx, "maxPriorityFeePerGas");
    if (!gas.valid || !gasPrice.valid || !maxFee.valid || !priorityFee.valid ||
        (gasPrice.value !== null && (maxFee.value !== null || priorityFee.value !== null)) ||
        (maxFee.value !== null && priorityFee.value !== null && priorityFee.value > maxFee.value)) {
      return invalid("Invalid transaction fee details", "The gas limit or fee fields are malformed or inconsistent.");
    }
    const items = [
      { label: "From", value: expectedAccount },
      { label: "Network", value: `EVM chain ${activeChain}` },
      { label: "To", value: typeof tx.to === "string" ? tx.to : "Contract deployment" },
      { label: "Native value", value: `${formatUnits(value, 18)} native token` },
      { label: "Gas limit", value: gas.value === null ? "Wallet will estimate" : gas.value.toString() },
    ];
    if (gasPrice.value !== null) {
      items.push({ label: "Gas price", value: `${formatUnits(gasPrice.value, 9)} Gwei` });
    } else if (maxFee.value !== null) {
      items.push({ label: "Maximum fee", value: `${formatUnits(maxFee.value, 9)} Gwei` });
      if (priorityFee.value !== null) {
        items.push({ label: "Priority fee cap", value: `${formatUnits(priorityFee.value, 9)} Gwei` });
      }
    } else {
      items.push({ label: "Fee", value: "Wallet will determine" });
    }
    const nonce = optionalTxQuantity(tx, "nonce");
    if (!nonce.valid) return invalid("Invalid transaction nonce", "The nonce must be a valid non-negative integer.");
    if (nonce.value !== null) items.push({ label: "Nonce", value: nonce.value.toString() });
    let title = tx.to ? "Send transaction" : "Deploy contract";
    let warning = "Review the destination and amount carefully before authorizing.";
    if (data !== "0x") {
      items.push({ label: "Calldata size", value: `${(data.length - 2) / 2} bytes` });
      let decoded = null;
      try {
        decoded = decodeFunctionData({ abi: TOKEN_ABI, data });
        if (encodeFunctionData({ abi: TOKEN_ABI, functionName: decoded.functionName, args: decoded.args }).toLowerCase() !== data.toLowerCase()) {
          decoded = null;
        }
      } catch {
        // Unknown calls remain signable only after showing bounded raw data.
      }
      const args = decoded?.args;
      if (decoded?.functionName === "approve" && args) {
        const amount = args[1];
        const unlimited = amount >= (1n << 255n);
        title = unlimited ? "Approve unlimited token spending" : "Approve token spending";
        warning = unlimited
          ? "This grants the spender effectively unlimited access to this token. The raw amount is in base units."
          : "This grants the spender permission to use the displayed raw token amount in base units.";
        items.push({ label: "Action", value: "Approve token allowance" });
        items.push({ label: "Spender", value: String(args[0]) });
        items.push({ label: "Token amount", value: unlimited ? "Unlimited" : `${amount.toString()} base units` });
      } else if (decoded?.functionName === "transfer" && args) {
        title = "Transfer tokens";
        items.push({ label: "Recipient", value: String(args[0]) });
        items.push({ label: "Token amount", value: `${args[1].toString()} base units` });
        warning = "Token decimals are not verified in this review; the amount is shown in base units.";
      } else if (decoded?.functionName === "transferFrom" && args) {
        title = "Transfer tokens";
        items.push({ label: "Token owner", value: String(args[0]) });
        items.push({ label: "Recipient", value: String(args[1]) });
        items.push({ label: "Token amount", value: `${args[2].toString()} base units` });
        warning = "Token decimals are not verified in this review; the amount is shown in base units.";
      } else if (decoded?.functionName === "setApprovalForAll" && args) {
        title = "Set NFT collection approval";
        items.push({ label: "Operator", value: String(args[0]) });
        items.push({ label: "Approval", value: args[1] ? "Approved for all assets" : "Approval revoked" });
        warning = args[1] ? "This operator can manage every NFT in the collection." : "This removes the operator's collection-wide approval.";
      } else {
        items.push({ label: "Method selector", value: data.length >= 10 ? data.slice(0, 10) : "None" });
        items.push({ label: "Contract data", value: bounded(data, 1_100) });
      }
    }
    return { valid: true, title, risk: "high", warning, items };
  }

  return invalid("Unsupported wallet request", `The signing method ${bounded(String(method), 80)} is not permitted.`);
}
