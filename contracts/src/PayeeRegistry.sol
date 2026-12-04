// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title PayeeRegistry
/// @notice Owner-managed name -> address mapping (Confirmation of Payee layer).
/// @dev QDay's ERC-8004 registry is closed for this challenge, so the mapping
///      lives in this contract. Names are stored as strings (so the UI can list
///      them) and looked up by keccak256(name). Re-registering a name updates
///      its address; revoking removes it. Only the owner can write.
contract PayeeRegistry {
    address public owner;

    mapping(bytes32 => address) private _payees;
    mapping(bytes32 => string) private _names;
    string[] private _nameList;
    // 1-based index into _nameList; 0 means "not in the list".
    mapping(bytes32 => uint256) private _nameIndex;

    event PayeeRegistered(string name, address indexed payee);
    event PayeeRevoked(string name, address indexed payee);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    error NotOwner(address caller);
    error ZeroAddress();
    error EmptyName();
    error NotRegistered(string name);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner(msg.sender);
        _;
    }

    constructor() {
        owner = msg.sender;
        emit OwnershipTransferred(address(0), msg.sender);
    }

    /// @notice Register (or update) a payee name -> address mapping.
    function registerPayee(string calldata name, address payee) external onlyOwner {
        if (payee == address(0)) revert ZeroAddress();
        if (bytes(name).length == 0) revert EmptyName();
        bytes32 h = keccak256(bytes(name));
        if (_nameIndex[h] == 0) {
            _nameList.push(name);
            _nameIndex[h] = _nameList.length; // 1-based
            _names[h] = name;
        }
        _payees[h] = payee;
        emit PayeeRegistered(name, payee);
    }

    /// @notice Remove a payee name from the registry.
    function revokePayee(string calldata name) external onlyOwner {
        bytes32 h = keccak256(bytes(name));
        address payee = _payees[h];
        if (payee == address(0)) revert NotRegistered(name);
        delete _payees[h];
        delete _names[h];
        // Swap-remove from the name list.
        uint256 idx = _nameIndex[h] - 1;
        uint256 last = _nameList.length - 1;
        if (idx != last) {
            string memory moved = _nameList[last];
            _nameList[idx] = moved;
            _nameIndex[keccak256(bytes(moved))] = idx + 1;
        }
        _nameList.pop();
        delete _nameIndex[h];
        emit PayeeRevoked(name, payee);
    }

    /// @notice Resolve a payee name. Returns (address, true) if registered,
    ///         (address(0), false) otherwise. Never reverts on unknown names.
    function resolvePayee(string calldata name) external view returns (address payee, bool registered) {
        payee = _payees[keccak256(bytes(name))];
        registered = payee != address(0);
    }

    /// @notice Resolve by name hash (cheaper for on-chain callers).
    function payeeOf(bytes32 hash_) external view returns (address payee, bool registered) {
        payee = _payees[hash_];
        registered = payee != address(0);
    }

    /// @notice keccak256 hash used as the mapping key for a name.
    function nameHash(string calldata name) external pure returns (bytes32) {
        return keccak256(bytes(name));
    }

    /// @notice All currently registered names (for the UI payee list).
    function registeredNames() external view returns (string[] memory) {
        return _nameList;
    }

    function registeredCount() external view returns (uint256) {
        return _nameList.length;
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }
}
