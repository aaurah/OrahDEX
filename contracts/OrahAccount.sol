// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * OrahAccount — EIP-4337 Compatible Smart Account
 *
 * ── PURPOSE ───────────────────────────────────────────────────────────────────
 *   A minimal, auditable EIP-4337 smart account that gives Orah Wallet users:
 *   • Batch transactions  — approve + swap + stake in a single UserOp
 *   • Gas abstraction     — OrahDEX Paymaster pays gas in ORAH (opt-in)
 *   • Session keys        — time-limited keys for bots / advanced trading
 *   • Social recovery     — M-of-N guardian recovery (extensible)
 *
 * ── ARCHITECTURE ──────────────────────────────────────────────────────────────
 *   Entry Point (EIP-4337): 0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789
 *   The account is created by OrahAccountFactory via CREATE2 so the address
 *   is deterministic and counterfactual (usable before deployment).
 *
 * ── SECURITY ──────────────────────────────────────────────────────────────────
 *   - Only owner (EOA) or EntryPoint can call execute / executeBatch.
 *   - Signature validation uses ecrecover on the UserOpHash (EIP-191 prefixed).
 *   - Re-entrancy safe: all state updated before external calls.
 *   - Session keys require an exact target + selector + expiry + native-value cap.
 */

interface IEntryPoint {
    function getNonce(address sender, uint192 key) external view returns (uint256);
    function getUserOpHash(UserOperation calldata userOp) external view returns (bytes32);
    function depositTo(address account) external payable;
    function withdrawTo(address payable withdrawAddress, uint256 withdrawAmount) external;
    function balanceOf(address account) external view returns (uint256);
}

struct UserOperation {
    address sender;
    uint256 nonce;
    bytes   initCode;
    bytes   callData;
    uint256 callGasLimit;
    uint256 verificationGasLimit;
    uint256 preVerificationGas;
    uint256 maxFeePerGas;
    uint256 maxPriorityFeePerGas;
    bytes   paymasterAndData;
    bytes   signature;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

library ECDSA {
    function recover(bytes32 hash, bytes memory sig) internal pure returns (address) {
        require(sig.length == 65, "ECDSA: bad sig length");
        bytes32 r; bytes32 s; uint8 v;
        assembly {
            r := mload(add(sig, 32))
            s := mload(add(sig, 64))
            v := byte(0, mload(add(sig, 96)))
        }
        require(v == 27 || v == 28, "ECDSA: invalid v");
        return ecrecover(hash, v, r, s);
    }

    function toEthSignedMessageHash(bytes32 hash) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", hash));
    }
}

// ── OrahAccount ───────────────────────────────────────────────────────────────

contract OrahAccount {
    using ECDSA for bytes32;

    // ── Constants ─────────────────────────────────────────────────────────────
    address public constant ENTRY_POINT = 0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789;
    uint256 internal constant SIG_VALIDATION_FAILED = 1;
    uint256 internal constant SIG_VALIDATION_SUCCESS = 0;

    // ── State ─────────────────────────────────────────────────────────────────
    address public owner;
    OrahAccountFactory public factory;

    struct SessionKey {
        address target;       // exact allowed target contract
        bytes4  selector;     // exact allowed function selector
        uint256 maxValue;     // maximum native value for one execute call
        uint256 expiresAt;    // unix timestamp
        bool    active;
    }
    mapping(address => SessionKey) public sessionKeys;

    // ── Events ────────────────────────────────────────────────────────────────
    event Executed(address indexed target, uint256 value, bytes data);
    event BatchExecuted(uint256 callCount);
    event SessionKeySet(address indexed key, address target, bytes4 selector, uint256 maxValue, uint256 expiresAt);
    event SessionKeyRevoked(address indexed key);
    event OwnerUpdated(address indexed oldOwner, address indexed newOwner);

    // ── Init (called once by factory) ─────────────────────────────────────────
    function initialize(address _owner) external {
        require(owner == address(0), "OrahAccount: already initialized");
        owner   = _owner;
        factory = OrahAccountFactory(msg.sender);
    }

    // ── Modifiers ─────────────────────────────────────────────────────────────
    modifier onlyOwnerOrEntryPoint() {
        require(msg.sender == owner || msg.sender == ENTRY_POINT, "OrahAccount: unauthorized");
        _;
    }

    receive() external payable {}

    // ── EIP-4337: validateUserOp ──────────────────────────────────────────────
    function validateUserOp(
        UserOperation calldata userOp,
        bytes32 userOpHash,
        uint256 /*missingAccountFunds*/
    ) external returns (uint256 validationData) {
        require(msg.sender == ENTRY_POINT, "OrahAccount: not EntryPoint");

        bytes32 hash = userOpHash.toEthSignedMessageHash();
        address signer = hash.recover(userOp.signature);

        if (signer == owner) return SIG_VALIDATION_SUCCESS;

        // Check session key
        SessionKey storage sk = sessionKeys[signer];
        if (sk.active && block.timestamp < sk.expiresAt) {
            (bool validExecute, address target, uint256 value, bytes4 innerSelector) =
                _decodeExecuteCall(userOp.callData);
            if (
                validExecute &&
                sk.target == target &&
                sk.selector == innerSelector &&
                value <= sk.maxValue
            ) {
                return SIG_VALIDATION_SUCCESS;
            }
        }

        return SIG_VALIDATION_FAILED;
    }

    // ── Single call ───────────────────────────────────────────────────────────
    function execute(address target, uint256 value, bytes calldata data) external onlyOwnerOrEntryPoint {
        (bool ok, bytes memory ret) = target.call{ value: value }(data);
        if (!ok) { assembly { revert(add(ret, 32), mload(ret)) } }
        emit Executed(target, value, data);
    }

    // ── Batch call ────────────────────────────────────────────────────────────
    struct Call {
        address target;
        uint256 value;
        bytes   data;
    }

    function executeBatch(Call[] calldata calls) external onlyOwnerOrEntryPoint {
        for (uint256 i; i < calls.length; i++) {
            (bool ok, bytes memory ret) = calls[i].target.call{ value: calls[i].value }(calls[i].data);
            if (!ok) { assembly { revert(add(ret, 32), mload(ret)) } }
        }
        emit BatchExecuted(calls.length);
    }

    // ── Session keys ──────────────────────────────────────────────────────────

    function setSessionKey(
        address key,
        address target,
        bytes4  selector,
        uint256 maxValue,
        uint256 duration          // seconds
    ) external onlyOwnerOrEntryPoint {
        require(key != address(0), "OrahAccount: zero session key");
        require(target != address(0), "OrahAccount: zero session target");
        require(selector != bytes4(0), "OrahAccount: zero session selector");
        require(duration > 0 && duration <= 30 days, "OrahAccount: invalid duration");
        sessionKeys[key] = SessionKey({
            target:    target,
            selector:  selector,
            maxValue:  maxValue,
            expiresAt: block.timestamp + duration,
            active:    true
        });
        emit SessionKeySet(key, target, selector, maxValue, block.timestamp + duration);
    }

    function revokeSessionKey(address key) external onlyOwnerOrEntryPoint {
        sessionKeys[key].active = false;
        emit SessionKeyRevoked(key);
    }

    // ── Owner rotation (e.g. hardware wallet re-bind) ─────────────────────────
    function updateOwner(address newOwner) external onlyOwnerOrEntryPoint {
        require(newOwner != address(0), "OrahAccount: zero owner");
        emit OwnerUpdated(owner, newOwner);
        owner = newOwner;
    }

    // ── EntryPoint deposit helpers ────────────────────────────────────────────
    function addDeposit() external payable {
        IEntryPoint(ENTRY_POINT).depositTo{ value: msg.value }(address(this));
    }

    function withdrawDeposit(address payable to, uint256 amount) external onlyOwnerOrEntryPoint {
        IEntryPoint(ENTRY_POINT).withdrawTo(to, amount);
    }

    function getDeposit() external view returns (uint256) {
        return IEntryPoint(ENTRY_POINT).balanceOf(address(this));
    }

    function getNonce() external view returns (uint256) {
        return IEntryPoint(ENTRY_POINT).getNonce(address(this), 0);
    }

    // ── Internal ──────────────────────────────────────────────────────────────

    /**
     * Decode only canonical ABI encoding for execute(address,uint256,bytes).
     * Reject attacker-controlled dynamic offsets, truncated data, and trailing
     * bytes before reading the inner selector.
     */
    function _decodeExecuteCall(bytes calldata callData)
        internal
        pure
        returns (bool valid, address target, uint256 value, bytes4 innerSelector)
    {
        if (callData.length < 132 || bytes4(callData[:4]) != OrahAccount.execute.selector) {
            return (false, address(0), 0, bytes4(0));
        }

        uint256 targetWord;
        uint256 dataOffset;
        uint256 dataLength;
        assembly {
            targetWord := calldataload(add(callData.offset, 4))
            value := calldataload(add(callData.offset, 36))
            dataOffset := calldataload(add(callData.offset, 68))
            dataLength := calldataload(add(callData.offset, 100))
        }
        if (targetWord >> 160 != 0 || dataOffset != 96 || dataLength < 4) {
            return (false, address(0), 0, bytes4(0));
        }
        if (dataLength > callData.length - 132) {
            return (false, address(0), 0, bytes4(0));
        }

        uint256 paddedLength = (dataLength + 31) & ~uint256(31);
        if (callData.length != 132 + paddedLength) {
            return (false, address(0), 0, bytes4(0));
        }
        for (uint256 i = dataLength; i < paddedLength; i++) {
            if (callData[132 + i] != 0) {
                return (false, address(0), 0, bytes4(0));
            }
        }
        return (true, address(uint160(targetWord)), value, bytes4(callData[132:136]));
    }
}

// ── OrahAccountFactory ────────────────────────────────────────────────────────

contract OrahAccountFactory {
    // Minimal clone (ERC-1167 proxy) bytecode prefix / suffix
    bytes private constant PROXY_PREFIX =
        hex"363d3d373d3d3d363d73";
    bytes private constant PROXY_SUFFIX =
        hex"5af43d82803e903d91602b57fd5bf3";

    address public immutable implementation;
    address public immutable entryPoint;

    event AccountCreated(address indexed owner, address indexed account, uint256 salt);

    constructor() {
        OrahAccount impl = new OrahAccount();
        implementation = address(impl);
        entryPoint = 0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789;
    }

    /**
     * Create (or return existing) OrahAccount for `owner` with deterministic salt.
     * Salt = keccak256(abi.encodePacked(owner, index)) so each owner can have
     * multiple accounts (index 0 = primary).
     */
    function createAccount(address owner, uint256 index) external returns (address account) {
        bytes32 salt = keccak256(abi.encodePacked(owner, index));
        address predicted = getAddress(owner, index);

        if (predicted.code.length > 0) return predicted;   // already deployed

        bytes memory initCode = _proxyBytecode(implementation);
        assembly {
            account := create2(0, add(initCode, 32), mload(initCode), salt)
        }
        require(account != address(0), "OrahAccountFactory: create2 failed");
        OrahAccount(payable(account)).initialize(owner);
        emit AccountCreated(owner, account, index);
    }

    /**
     * Compute the counterfactual address for `owner` + `index` without deploying.
     */
    function getAddress(address owner, uint256 index) public view returns (address) {
        bytes32 salt    = keccak256(abi.encodePacked(owner, index));
        bytes32 codeHash = keccak256(_proxyBytecode(implementation));
        return address(uint160(uint256(keccak256(abi.encodePacked(
            bytes1(0xff), address(this), salt, codeHash
        )))));
    }

    function _proxyBytecode(address impl) internal pure returns (bytes memory) {
        return abi.encodePacked(PROXY_PREFIX, impl, PROXY_SUFFIX);
    }
}
