// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Test} from "forge-std/Test.sol";
import {IPayable} from "@reactive/src/interfaces/IPayable.sol";
import {AbstractPayer} from "@reactive/src/base/AbstractPayer.sol";
import {OsusuHub} from "../src/OsusuHub.sol";
import {MockUSDC, MockSystem} from "./Mocks.sol";

contract OsusuHubTest is Test {
    uint256 constant USDC = 1e6;
    uint256 constant AMOUNT = 1 * USDC;
    uint256 constant ROUND = 180;
    uint256 constant MIN = USDC / 10;
    uint256 constant FEE = 0.0001 ether;

    MockUSDC usdc;
    MockSystem proxy; // stands in for Reactive's callback proxy on Base
    OsusuHub hub;
    address reactive = makeAddr("osusu-reactive");
    address reactiveDeployer = makeAddr("osusu-reactive-deployer");
    address ada = makeAddr("ada");
    address bayo = makeAddr("bayo");
    address chidi = makeAddr("chidi");
    address dayo = makeAddr("dayo");
    address stranger = makeAddr("stranger");
    address[] members;

    function setUp() public {
        usdc = new MockUSDC();
        proxy = new MockSystem();
        hub = new OsusuHub(IPayable(payable(address(proxy))), reactive, reactiveDeployer, address(usdc), MIN, FEE);
        members = [ada, bayo, chidi, dayo];
        for (uint256 i; i < members.length; ++i) _fund(members[i], 100 * USDC);
    }

    // ------------------------------------------------------------ helpers

    function _fund(address who, uint256 amount) internal {
        usdc.mint(who, amount);
        vm.prank(who);
        usdc.approve(address(hub), type(uint256).max);
    }

    function _create(address[] memory m) internal returns (uint256 id) {
        id = hub.createCircle{value: FEE}("Kano traders", AMOUNT, ROUND, m);
    }

    function _startedCircle() internal returns (uint256 id) {
        id = _create(members);
        for (uint256 i; i < members.length; ++i) {
            vm.prank(members[i]);
            hub.join(id);
        }
    }

    function _payAll(uint256 id) internal {
        for (uint256 i; i < members.length; ++i) {
            _contrib(members[i], id);
        }
    }

    /// @dev A close exactly as Reactive Network delivers it: from the proxy, with the requester in the first slot.
    function _reactiveClose(uint256 id, uint256 round) internal returns (bool) {
        vm.prank(address(proxy));
        return hub.closeRoundIfReady(reactive, id, round);
    }

    /// @dev Pay the current round as `who`. The round is read first, because a read would use up vm.prank.
    function _contrib(address who, uint256 id) internal {
        uint256 r = _round(id);
        vm.prank(who);
        hub.contribute(id, r);
    }

    function _round(uint256 id) internal view returns (uint256) {
        return hub.getCircle(id).round;
    }

    // ------------------------------------------------------------ creating and joining

    function test_createCircle_refusesBadSettings() public {
        address[] memory one = new address[](1);
        one[0] = ada;
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.BadCircle.selector, "member count"));
        hub.createCircle{value: FEE}("x", AMOUNT, ROUND, one);

        address[] memory dup = new address[](2);
        dup[0] = ada;
        dup[1] = ada;
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.BadCircle.selector, "duplicate member"));
        hub.createCircle{value: FEE}("x", AMOUNT, ROUND, dup);

        address[] memory zero = new address[](2);
        zero[0] = ada;
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.BadCircle.selector, "zero member"));
        hub.createCircle{value: FEE}("x", AMOUNT, ROUND, zero);

        vm.expectRevert(abi.encodeWithSelector(OsusuHub.BadCircle.selector, "amount"));
        hub.createCircle{value: FEE}("x", MIN - 1, ROUND, members);
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.BadCircle.selector, "round length"));
        hub.createCircle{value: FEE}("x", AMOUNT, 59, members);
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.BadCircle.selector, "name"));
        hub.createCircle{value: FEE}("", AMOUNT, ROUND, members);

        address[] memory thirteen = new address[](13);
        for (uint256 i; i < 13; ++i) thirteen[i] = address(uint160(1000 + i));
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.BadCircle.selector, "member count"));
        hub.createCircle{value: FEE}("x", AMOUNT, ROUND, thirteen);
    }

    function test_createCircle_costsExactlyTheFee_whichStaysForCallbacks() public {
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.WrongFee.selector, 0, FEE));
        hub.createCircle("x", AMOUNT, ROUND, members);
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.WrongFee.selector, FEE + 1, FEE));
        hub.createCircle{value: FEE + 1}("x", AMOUNT, ROUND, members);
        uint256 before = address(hub).balance;
        _create(members);
        assertEq(address(hub).balance - before, FEE);
        assertEq(hub.getCircle(1).token, address(usdc), "every circle saves in the hub's one token");
    }

    function test_constructor_refusesATokenThatIsNotAContract() public {
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.BadCircle.selector, "token is not a contract"));
        new OsusuHub(IPayable(payable(address(proxy))), reactive, reactiveDeployer, ada, MIN, FEE);
    }

    function test_payingForSomeone_creditsTheMember_andTheirDepositComesBackToThem() public {
        address daughter = makeAddr("daughter-in-london");
        _fund(daughter, 100 * USDC);
        uint256 id = _create(members);
        vm.expectEmit(true, true, true, true, address(hub));
        emit OsusuHub.PaidFor(id, 0, chidi, daughter);
        vm.prank(daughter);
        hub.joinFor(id, chidi);
        assertTrue(hub.hasJoined(id, chidi));
        assertEq(hub.depositOf(id, chidi), AMOUNT);
        for (uint256 i; i < 4; ++i) {
            if (members[i] == chidi) continue;
            vm.prank(members[i]);
            hub.join(id);
        }
        uint256 chidiStart = usdc.balanceOf(chidi);
        for (uint256 r = 1; r <= 4; ++r) {
            for (uint256 i; i < 4; ++i) {
                vm.prank(members[i] == chidi ? daughter : members[i]);
                if (members[i] == chidi) hub.contributeFor(id, r, chidi);
                else hub.contribute(id, r);
            }
            vm.prank(address(proxy));
            hub.closeRoundIfReady(reactive, id, r);
        }
        assertEq(usdc.balanceOf(chidi) - chidiStart, 4 * AMOUNT + AMOUNT, "chidi took round 3 and got the deposit back");
        assertEq(usdc.balanceOf(daughter), 100 * USDC - 5 * AMOUNT, "the payer only ever paid");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.NotAMember.selector, 1, stranger));
        hub.joinFor(1, stranger);
    }

    function test_aPaymentNamesItsRound_soALatePaymentIsNotCountedForTheNextRound() public {
        uint256 id = _startedCircle();
        for (uint256 i; i < 3; ++i) {
            vm.prank(members[i]);
            hub.contribute(id, 1);
        }
        vm.warp(block.timestamp + ROUND);
        _reactiveClose(id, 1); // dayo was covered from the deposit
        vm.prank(dayo);
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.WrongRound.selector, id, 1, 2));
        hub.contribute(id, 1);
        vm.prank(dayo);
        hub.contribute(id, 2);
    }

    function test_join_takesADeposit_andTheLastJoinOpensRoundOne() public {
        uint256 id = _create(members);
        for (uint256 i; i < 3; ++i) {
            vm.prank(members[i]);
            hub.join(id);
        }
        assertEq(_round(id), 0, "waits for everyone");
        assertEq(usdc.balanceOf(address(hub)), 3 * AMOUNT);

        vm.expectEmit(true, true, true, true, address(hub));
        emit OsusuHub.RoundOpened(id, 1, ada, block.timestamp + ROUND);
        vm.prank(dayo);
        hub.join(id);
        assertEq(_round(id), 1);
        assertEq(hub.currentRecipient(id), ada, "the first member in the order takes round 1");
        assertEq(hub.depositOf(id, dayo), AMOUNT);
    }

    function test_join_refusesStrangersAndRepeats() public {
        uint256 id = _create(members);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.NotAMember.selector, id, stranger));
        hub.join(id);
        vm.prank(ada);
        hub.join(id);
        vm.prank(ada);
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.AlreadyJoined.selector, id, ada));
        hub.join(id);
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.UnknownCircle.selector, 99));
        hub.join(99);
    }

    function test_leave_beforeTheStartRefunds_afterTheStartIsRefused() public {
        uint256 id = _create(members);
        vm.prank(ada);
        hub.join(id);
        uint256 before = usdc.balanceOf(ada);
        vm.prank(ada);
        hub.leave(id);
        assertEq(usdc.balanceOf(ada), before + AMOUNT, "deposit back");
        assertEq(hub.getCircle(id).joined, 0);
        vm.prank(ada);
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.NotJoined.selector, id, ada));
        hub.leave(id);

        for (uint256 i; i < members.length; ++i) {
            vm.prank(members[i]);
            hub.join(id);
        }
        vm.prank(ada);
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.NotOpen.selector, id));
        hub.leave(id);
    }

    // ------------------------------------------------------------ the whole circle

    function test_fullCircle_everyoneTakesThePotOnce_andGetsTheirDepositBack() public {
        uint256 id = _startedCircle();

        for (uint256 r = 1; r <= 4; ++r) {
            address taker = members[r - 1];
            _payAll(id);
            uint256 before = usdc.balanceOf(taker);
            assertTrue(_reactiveClose(id, r), "closes the moment everyone has paid");
            uint256 got = usdc.balanceOf(taker) - before;
            if (r < 4) assertEq(got, 4 * AMOUNT, "the pot goes to this round's member");
            else assertEq(got, 4 * AMOUNT + AMOUNT, "last round: the pot plus the deposit back");
        }

        OsusuHub.Circle memory c = hub.getCircle(id);
        assertTrue(c.done);
        assertEq(usdc.balanceOf(address(hub)), 0, "the hub keeps nothing");
        for (uint256 i; i < 4; ++i) {
            assertEq(usdc.balanceOf(members[i]), 100 * USDC, "everyone ends with what they were funded with");
        }
        assertEq(hub.currentRecipient(id), address(0));
        vm.prank(ada);
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.NotOpen.selector, id));
        hub.contribute(id, 4);
    }

    // ------------------------------------------------------------ the close is a poke

    function test_closeRoundIfReady_doesNothingUntilReady_closesOnce_andIgnoresStaleRounds() public {
        uint256 id = _startedCircle();
        for (uint256 i; i < 3; ++i) {
            _contrib(members[i], id);
        }
        uint256 hubBefore = usdc.balanceOf(address(hub));
        assertFalse(_reactiveClose(id, 1), "three of four paid, time not up: not ready");
        vm.prank(stranger);
        assertFalse(hub.closeRoundIfReady(stranger, id, 1), "a stranger's request is the same no-op");
        assertEq(usdc.balanceOf(address(hub)), hubBefore, "nothing moved");
        assertEq(_round(id), 1);

        _contrib(dayo, id);
        assertFalse(_reactiveClose(id, 2), "a future round is not ready");
        assertTrue(_reactiveClose(id, 1));
        assertFalse(_reactiveClose(id, 1), "a repeated request changes nothing");
        assertEq(_round(id), 2);

        vm.warp(block.timestamp + ROUND);
        assertFalse(_reactiveClose(id, 1), "a stale request never closes a later round");
        assertEq(_round(id), 2);
        assertFalse(_reactiveClose(99, 1), "an unknown circle is not ready");
    }

    function test_closeRound_explainsWhyItIsNotReady() public {
        uint256 id = _startedCircle();
        OsusuHub.Circle memory c = hub.getCircle(id);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.NotReady.selector, id, 1, c.endsAt, 0, 4));
        hub.closeRound(id, 1);
    }

    function test_anyoneCanCloseAReadyRound_soMoneyCannotGetStuck() public {
        uint256 id = _startedCircle();
        _payAll(id);
        uint256 before = usdc.balanceOf(ada);
        vm.prank(stranger);
        hub.closeRound(id, 1);
        assertEq(usdc.balanceOf(ada) - before, 4 * AMOUNT, "the pot still goes to the member whose turn it is");
        assertEq(usdc.balanceOf(stranger), 0, "the closer gets nothing");
    }

    function test_closeLabels_onlyOurReactiveContractThroughTheProxyCountsAsAutomatic() public {
        uint256 id = _startedCircle();

        _payAll(id);
        vm.expectEmit(true, true, true, true, address(hub));
        emit OsusuHub.RoundClosed(id, 1, ada, 4 * AMOUNT, 4, address(proxy), reactive, true);
        _reactiveClose(id, 1);

        _payAll(id);
        address other = makeAddr("someone-elses-reactive");
        vm.expectEmit(true, true, true, true, address(hub));
        emit OsusuHub.RoundClosed(id, 2, bayo, 4 * AMOUNT, 4, address(proxy), other, false);
        vm.prank(address(proxy));
        hub.closeRoundIfReady(other, id, 2);

        _payAll(id);
        vm.expectEmit(true, true, true, true, address(hub));
        emit OsusuHub.RoundClosed(id, 3, chidi, 4 * AMOUNT, 4, stranger, address(0), false);
        vm.prank(stranger);
        hub.closeRoundIfReady(reactive, id, 3); // claiming to be Reactive from outside the proxy does not count

        _payAll(id);
        vm.expectEmit(true, true, true, true, address(hub));
        emit OsusuHub.RoundClosed(id, 4, dayo, 4 * AMOUNT, 4, address(proxy), reactiveDeployer, true);
        vm.prank(address(proxy));
        hub.closeRoundIfReady(reactiveDeployer, id, 4); // a proxy that names the deployer's ReactVM also counts
    }

    // ------------------------------------------------------------ late and missed payments

    function test_aLatePaymentCounts_untilTheRoundIsClosed() public {
        uint256 id = _startedCircle();
        for (uint256 i; i < 3; ++i) {
            _contrib(members[i], id);
        }
        vm.warp(block.timestamp + ROUND + 1);
        assertTrue(hub.isReady(id, 1), "time is up");
        _contrib(dayo, id);
        assertTrue(_reactiveClose(id, 1));
        assertEq(hub.depositOf(id, dayo), AMOUNT, "paid late but before the close: deposit untouched");
    }

    function test_aMissedPayment_isCoveredFromThatMembersDeposit() public {
        uint256 id = _startedCircle();
        for (uint256 i; i < 3; ++i) {
            if (members[i] == chidi) continue;
            _contrib(members[i], id);
        }
        _contrib(dayo, id);
        assertFalse(_reactiveClose(id, 1), "chidi has not paid and time is not up");

        vm.warp(block.timestamp + ROUND);
        uint256 before = usdc.balanceOf(ada);
        vm.expectEmit(true, true, true, true, address(hub));
        emit OsusuHub.Covered(id, 1, chidi, AMOUNT);
        assertTrue(_reactiveClose(id, 1));
        assertEq(usdc.balanceOf(ada) - before, 4 * AMOUNT, "ada still gets a full pot");
        assertEq(hub.depositOf(id, chidi), 0);

        // A second miss, with the deposit gone, shrinks the pot instead of taking anyone else's money.
        _contrib(ada, id);
        _contrib(bayo, id);
        _contrib(dayo, id);
        vm.warp(block.timestamp + ROUND);
        before = usdc.balanceOf(bayo);
        assertTrue(_reactiveClose(id, 2));
        assertEq(usdc.balanceOf(bayo) - before, 3 * AMOUNT);

        // Chidi pays again, takes round 3's pot, and at the end gets no deposit back.
        _payAll(id);
        _reactiveClose(id, 3);
        _payAll(id);
        uint256 chidiBefore = usdc.balanceOf(chidi);
        uint256 dayoBefore = usdc.balanceOf(dayo);
        _reactiveClose(id, 4);
        assertEq(usdc.balanceOf(chidi), chidiBefore, "chidi's deposit was used up");
        assertEq(usdc.balanceOf(dayo) - dayoBefore, 4 * AMOUNT + AMOUNT);
        assertEq(usdc.balanceOf(address(hub)), 0);
    }

    // ------------------------------------------------------------ guards

    function test_contribute_refusesStrangersRepeatsAndUnstartedCircles() public {
        uint256 id = _create(members);
        vm.prank(ada);
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.NotOpen.selector, id));
        hub.contribute(id, 0);
        for (uint256 i; i < members.length; ++i) {
            vm.prank(members[i]);
            hub.join(id);
        }
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.NotAMember.selector, id, stranger));
        hub.contribute(id, 1);
        _contrib(ada, id);
        vm.prank(ada);
        vm.expectRevert(abi.encodeWithSelector(OsusuHub.AlreadyPaid.selector, id, 1, ada));
        hub.contribute(id, 1);
    }

    function test_aBlockedRecipient_doesNotStopTheRound_andCanClaimLater() public {
        uint256 id = _startedCircle();
        _payAll(id);
        usdc.setBlocked(ada, true);
        assertTrue(_reactiveClose(id, 1), "the round still closes");
        assertEq(hub.owed(address(usdc), ada), 4 * AMOUNT);
        assertEq(_round(id), 2);

        vm.prank(ada);
        vm.expectRevert(AbstractPayer.TransferFailed.selector);
        hub.claim(address(usdc));
        usdc.setBlocked(ada, false);
        uint256 before = usdc.balanceOf(ada);
        vm.prank(ada);
        hub.claim(address(usdc));
        assertEq(usdc.balanceOf(ada) - before, 4 * AMOUNT);
        assertEq(hub.owed(address(usdc), ada), 0);
    }

    function test_feeFunding_onlyTheProxyCanTakeFees() public {
        vm.deal(address(hub), 1 ether);
        vm.prank(stranger);
        vm.expectRevert();
        hub.pay(1 ether);
        vm.prank(address(proxy));
        hub.pay(0.1 ether);
        assertEq(address(proxy).balance, 0.1 ether);
        hub.coverDebt(); // the stand-in proxy reports no debt: a no-op anyone may call
    }

    // ------------------------------------------------------------ gas for the biggest circle

    function test_gas_theLastRoundOfATwelvePersonCircleFitsTheCallback() public {
        address[] memory twelve = new address[](12);
        for (uint256 i; i < 12; ++i) {
            twelve[i] = address(uint160(0xA000 + i));
            _fund(twelve[i], 100 * USDC);
        }
        uint256 id = _create(twelve);
        for (uint256 i; i < 12; ++i) {
            vm.prank(twelve[i]);
            hub.join(id);
        }
        uint256 worst;
        for (uint256 r = 1; r <= 12; ++r) {
            for (uint256 i; i < 12; ++i) {
                if (r == 12 && i % 2 == 0) continue; // half miss the last round: the most work
                _contrib(twelve[i], id);
            }
            if (r == 12) vm.warp(block.timestamp + ROUND);
            vm.prank(address(proxy));
            uint256 g = gasleft();
            hub.closeRoundIfReady(reactive, id, r);
            g -= gasleft();
            if (g > worst) worst = g;
        }
        assertTrue(hub.getCircle(id).done);
        emit log_named_uint("worst close, 12 members (gas)", worst);
        // OsusuReactive asks for 2,000,000 gas; the proxy keeps about 130,000 for itself. Real USDC transfers cost
        // more than this test token's, so keep a wide margin.
        assertLt(worst, 900_000);
    }

    // ------------------------------------------------------------ fuzz: random payers, times and closers

    function testFuzz_moneyOnlyEverReachesTheScheduledMember(uint256 seed) public {
        uint256 id = _startedCircle();
        uint256 total = _totalHeld();
        for (uint256 step; step < 40 && !hub.getCircle(id).done; ++step) {
            uint256 roll = uint256(keccak256(abi.encode(seed, step)));
            uint256 action = roll % 4;
            if (action == 0) {
                address m = members[(roll >> 8) % 4];
                if (!hub.hasPaid(id, _round(id), m)) {
                    _contrib(m, id);
                }
            } else if (action == 1) {
                vm.warp(block.timestamp + ((roll >> 8) % (2 * ROUND)));
            } else {
                _fuzzClose(id, roll);
            }
            _checkBooks(id, total);
        }
    }

    uint256[4] internal _left; // each member's deposit after covering, refunded if the last round closes

    /// @dev One close attempt by a random caller, sometimes for the wrong round, checked to the last unit.
    function _fuzzClose(uint256 id, uint256 roll) internal {
        address[3] memory closers = [stranger, address(proxy), ada];
        address closer = closers[(roll >> 8) % 3];
        uint256 r = _round(id);
        uint256 askRound = (roll >> 16) % 3 == 0 ? r + ((roll >> 24) % 3) : r;
        bool ready = hub.isReady(id, askRound);
        uint256 pot = ready ? _expectedPot(id, r) : 0;
        uint256[4] memory before;
        for (uint256 i; i < 4; ++i) before[i] = usdc.balanceOf(members[i]);

        vm.prank(closer);
        bool closed = hub.closeRoundIfReady(closer, id, askRound);
        assertEq(closed, ready, "closes exactly when ready");

        for (uint256 i; i < 4; ++i) {
            uint256 expected = before[i];
            if (closed && i == r - 1) expected += pot;
            if (closed && r == 4) expected += _left[i];
            assertEq(usdc.balanceOf(members[i]), expected, "only the scheduled member is paid");
        }
        if (closer != ada) assertEq(usdc.balanceOf(closer), 0, "a closer gains nothing");
    }

    function _expectedPot(uint256 id, uint256 r) internal returns (uint256 pot) {
        pot = uint256(hub.getCircle(id).paidCount) * AMOUNT;
        for (uint256 i; i < 4; ++i) {
            uint256 d = hub.depositOf(id, members[i]);
            if (!hub.hasPaid(id, r, members[i])) {
                uint256 take = d < AMOUNT ? d : AMOUNT;
                pot += take;
                d -= take;
            }
            _left[i] = d;
        }
    }

    function _totalHeld() internal view returns (uint256 sum) {
        sum = usdc.balanceOf(address(hub));
        for (uint256 i; i < 4; ++i) sum += usdc.balanceOf(members[i]);
    }

    /// @dev The hub holds exactly the deposits plus this round's payments, and no money is created or lost.
    function _checkBooks(uint256 id, uint256 total) internal view {
        OsusuHub.Circle memory c = hub.getCircle(id);
        uint256 deposits;
        for (uint256 i; i < 4; ++i) deposits += hub.depositOf(id, members[i]);
        uint256 held = c.done ? 0 : uint256(c.paidCount) * AMOUNT;
        assertEq(usdc.balanceOf(address(hub)), deposits + held, "the hub holds exactly what it owes");
        assertEq(_totalHeld(), total, "no money created or lost");
    }
}
