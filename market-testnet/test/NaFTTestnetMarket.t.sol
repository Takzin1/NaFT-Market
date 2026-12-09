// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
import "../src/NaFTTestnetMarket.sol";
interface Vm {
    function chainId(uint256) external;
    function prank(address) external;
    function expectRevert(bytes4) external;
    function warp(uint256) external;
}
contract NaFTTestnetMarketTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    NaFTTestnetMarket m;
    address constant SELLER = address(0xA11CE);
    address constant BUYER = address(0xB0B);
    bytes32 constant LOT = keccak256("SYN-001");
    bytes32 constant EVIDENCE = keccak256("evidence");
    function setUp() public {
        vm.chainId(31337);
        m = new NaFTTestnetMarket();
        m.issue(LOT, keccak256("package"), EVIDENCE, keccak256("policy"), SELLER, 1000000);
    }
    function listing(uint128 quantity, uint128 price) private returns (bytes32) {
        vm.prank(SELLER);
        m.convert(LOT, quantity, false, keccak256("convert"));
        vm.prank(SELLER);
        return m.list(LOT, quantity, price, uint64(block.timestamp + 100), keccak256("list"));
    }
    function testLifecycleAndConservation() public {
        bytes32 id = listing(800000, 2400);
        m.fundMockJPY(BUYER, 3000, keccak256("fund"));
        vm.prank(BUYER);
        m.buy(id, 2400, 800000);
        vm.prank(BUYER);
        m.retire(LOT, 500000, keccak256("purpose"), keccak256("retire"));
        vm.prank(BUYER);
        m.convert(LOT, 100000, true, keccak256("reverse"));
        (, , , uint128 issued, uint128 retired, ) = m.lots(LOT);
        require(issued == 1000000 && retired == 500000);
        require(m.rawBalance(LOT, SELLER) + m.rawBalance(LOT, BUYER) +
            m.convertedBalance(LOT, SELLER) + m.convertedBalance(LOT, BUYER) +
            m.escrow(LOT) + retired == issued);
        require(m.mockJPY(SELLER) == 2400 && m.mockJPY(BUYER) == 600);
        vm.expectRevert(NaFTTestnetMarket.Inactive.selector);
        vm.prank(BUYER);
        m.buy(id, 2400, 800000);
    }
    function testRevertWhenSettlementIsUnderfundedWithoutMovingAssets() public {
        bytes32 id = listing(100, 20);
        vm.expectRevert(NaFTTestnetMarket.Insufficient.selector);
        vm.prank(BUYER);
        m.buy(id, 20, 100);
        require(m.escrow(LOT) == 100 && m.convertedBalance(LOT, BUYER) == 0);
        require(m.mockJPY(SELLER) == 0);
    }
    function testDuplicateEvidenceAndUnauthorizedIssuance() public {
        vm.expectRevert(NaFTTestnetMarket.Duplicate.selector);
        m.issue(keccak256("another"), keccak256("p"), EVIDENCE, keccak256("policy"), BUYER, 1);
        vm.expectRevert(NaFTTestnetMarket.Denied.selector);
        vm.prank(BUYER);
        m.issue(keccak256("new"), keccak256("p"), keccak256("e"), keccak256("policy"), BUYER, 1);
    }
    function testReplayAndOverspend() public {
        vm.prank(SELLER);
        m.convert(LOT, 1, false, keccak256("request"));
        vm.expectRevert(NaFTTestnetMarket.Duplicate.selector);
        vm.prank(SELLER);
        m.convert(LOT, 1, false, keccak256("request"));
        vm.expectRevert(NaFTTestnetMarket.Insufficient.selector);
        vm.prank(SELLER);
        m.convert(LOT, 1000000, false, keccak256("new request"));
    }
    function testRevocationAndPauseStillAllowCancellation() public {
        bytes32 id = listing(100, 20);
        m.fundMockJPY(BUYER, 20, keccak256("fund"));
        m.revoke(LOT, keccak256("revision"));
        vm.expectRevert(NaFTTestnetMarket.Inactive.selector);
        vm.prank(BUYER);
        m.buy(id, 20, 100);
        m.setPaused(true);
        vm.prank(SELLER);
        m.cancel(id);
        require(m.convertedBalance(LOT, SELLER) == 100 && m.escrow(LOT) == 0);
    }
    function testExpiryAndExpectedTerms() public {
        bytes32 id = listing(100, 20);
        m.fundMockJPY(BUYER, 20, keccak256("fund"));
        vm.expectRevert(NaFTTestnetMarket.Invalid.selector);
        vm.prank(BUYER);
        m.buy(id, 19, 100);
        vm.warp(block.timestamp + 100);
        vm.expectRevert(NaFTTestnetMarket.Inactive.selector);
        vm.prank(BUYER);
        m.buy(id, 20, 100);
    }
    function testMainnetRejected() public {
        vm.chainId(1);
        vm.expectRevert(NaFTTestnetMarket.WrongChain.selector);
        new NaFTTestnetMarket();
        vm.expectRevert(NaFTTestnetMarket.WrongChain.selector);
        m.setPaused(true);
    }
    function testFuzzConversionConserves(uint128 amount) public {
        amount = uint128(uint256(amount) % 1000000 + 1);
        vm.prank(SELLER);
        m.convert(LOT, amount, false, keccak256("fuzz"));
        require(m.rawBalance(LOT, SELLER) + m.convertedBalance(LOT, SELLER) == 1000000);
    }
}
