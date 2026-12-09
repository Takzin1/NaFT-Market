// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC1155Receiver} from "@openzeppelin/contracts/token/ERC1155/IERC1155Receiver.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";

interface IDvP {
    function settle(bytes32 id) external;
    function refund(bytes32 id) external;
    function fundPayment(bytes32 id) external;
}

/// @notice TEST FIXTURE ONLY: a buyer that tries to re-enter the settlement contract when it receives the units.
///         It catches the failure so that the outer settlement can complete, and records what happened.
contract ReentrantBuyer is IERC1155Receiver {
    IDvP public immutable dvp;
    bytes32 public target;
    uint256 public reentryAttempts;
    uint256 public reentrySucceeded;
    bool public revertOnReceive;

    constructor(IDvP dvp_) {
        dvp = dvp_;
    }

    function approveToken(IERC20 token, address spender, uint256 amount) external {
        token.approve(spender, amount);
    }

    function fund(bytes32 id) external {
        dvp.fundPayment(id);
    }

    function arm(bytes32 id, bool revertInstead) external {
        target = id;
        revertOnReceive = revertInstead;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external returns (bytes4) {
        if (revertOnReceive) revert("receiver refuses");
        if (target != bytes32(0)) {
            reentryAttempts += 1;
            try dvp.settle(target) {
                reentrySucceeded += 1;
            } catch {}
            try dvp.refund(target) {
                reentrySucceeded += 1;
            } catch {}
        }
        return IERC1155Receiver.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata) external pure returns (bytes4) {
        return IERC1155Receiver.onERC1155BatchReceived.selector;
    }

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == type(IERC1155Receiver).interfaceId || interfaceId == type(IERC165).interfaceId;
    }
}
