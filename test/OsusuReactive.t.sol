// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Test, Vm } from "forge-std/Test.sol";
import { IReactive } from "@reactive/src/interfaces/IReactive.sol";
import { IPayable } from "@reactive/src/interfaces/IPayable.sol";
import { AbstractPayer } from "@reactive/src/base/AbstractPayer.sol";
import { OsusuHub } from "../src/OsusuHub.sol";
import { OsusuReactive } from "../src/OsusuReactive.sol";
import { MockSystem, MockUSDC } from "./Mocks.sol";

/// @dev Shared wiring: Reactive's system contract stand-in at its real address, and helpers to deliver logs.
abstract contract ReactiveBase is Test {
    address constant SYSTEM = 0x8888888888888888888888888888888888888888;
    address constant CRON_SOURCE = 0x0000000000000000000000000000000000fffFfF;
    uint256 constant IGNORE = 0xa65f96fc951c35ead38878e0f0b7a3c744a6f5ccc1476b313353ce31712313ad;
    uint256 constant CRON100 = 0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70;
    uint256 constant CRON1000 = 0xe20b31294d84c3661ddc8f423abb9c70310d0cf172aa2714ead78029b325e3f4;
    uint256 constant CRON10000 = 0xd214e1d84db704ed42d37f538ea9bf71e44ba28bc1cc088b2f5deca654677a56;
    uint256 constant BASE_SEPOLIA = 84532;

    // Topic 0 of the hub's events, taken from the hub itself so a renamed event breaks these tests.
    uint256 immutable PAID = uint256(OsusuHub.Paid.selector);
    uint256 immutable OPENED = uint256(OsusuHub.RoundOpened.selector);
    uint256 immutable CLOSED = uint256(OsusuHub.RoundClosed.selector);

    MockSystem sys;
    OsusuReactive rc;

    function _installSystem() internal {
        vm.etch(SYSTEM, address(new MockSystem()).code);
        sys = MockSystem(payable(SYSTEM));
    }

    function _sub(uint256 chainId, address c, uint256 topic0) internal view returns (bool) {
        return sys.subscribed(sys.key(chainId, c, topic0, IGNORE, IGNORE, IGNORE));
    }

    function _record(address emitter, uint256 t0, uint256 t1, uint256 t2, bytes memory data)
        internal
        view
        returns (IReactive.LogRecord memory)
    {
        return IReactive.LogRecord({
            chainId: BASE_SEPOLIA,
            contractAddress: emitter,
            topic0: t0,
            topic1: t1,
            topic2: t2,
            topic3: uint256(uint160(address(0xBEEF))),
            data: data,
            blockNumber: block.number,
            opCode: 4,
            blockHash: 0,
            txHash: 0,
            logIndex: 0
        });
    }

    function _react(IReactive.LogRecord memory rec) internal {
        vm.prank(SYSTEM);
        rc.react(rec);
    }

    function _tick(uint256 topic) internal {
        IReactive.LogRecord memory rec = IReactive.LogRecord({
            chainId: block.chainid,
            contractAddress: CRON_SOURCE,
            topic0: topic,
            topic1: 0,
            topic2: 0,
            topic3: 0,
            data: abi.encode(block.number),
            blockNumber: block.number,
            opCode: 1,
            blockHash: 0,
            txHash: 0,
            logIndex: 0
        });
        _react(rec);
    }
}

contract OsusuReactiveTest is ReactiveBase {
    address hub = makeAddr("hub");
    address stranger = makeAddr("stranger");

    function setUp() public {
        _installSystem();
        rc = new OsusuReactive(BASE_SEPOLIA);
        rc.setHub(hub);
    }

    function _paid(uint256 id, uint256 round, uint256 paidCount, uint256 size, uint256 endsAt) internal {
        _react(_record(hub, PAID, id, round, abi.encode(paidCount, size, endsAt)));
    }

    function _opened(uint256 id, uint256 round, uint256 endsAt) internal {
        _react(_record(hub, OPENED, id, round, abi.encode(endsAt)));
    }

    function _closed(uint256 id, uint256 round) internal {
        _react(_record(hub, CLOSED, id, round, abi.encode(4e6, 4, address(1), address(rc), true)));
    }

    function _assertAsked(uint256 i, uint256 id, uint256 round) internal view {
        MockSystem.Request memory q = sys.request(i);
        assertEq(q.chainId, BASE_SEPOLIA);
        assertEq(q.recipient, hub);
        assertEq(q.sender, address(rc));
        assertEq(q.gasLimit, rc.CALLBACK_GAS_LIMIT());
        assertEq(
            q.payload,
            abi.encodeWithSignature("closeRoundIfReady(address,uint256,uint256)", address(0), id, round),
            "a poke for exactly this round, with the slot Reactive fills left empty"
        );
    }

    // ------------------------------------------------------------ wiring

    function test_setHub_subscribesToTheHubsThreeEvents_onceAndOwnerOnly() public view {
        assertTrue(_sub(BASE_SEPOLIA, hub, PAID));
        assertTrue(_sub(BASE_SEPOLIA, hub, OPENED));
        assertTrue(_sub(BASE_SEPOLIA, hub, CLOSED));
        assertEq(sys.subscriptionCount(), 3, "and no clock until a round is open");
        assertEq(rc.cronTopic(), 0);
    }

    function test_setHub_refusesAStrangerAndASecondCall() public {
        OsusuReactive fresh = new OsusuReactive(BASE_SEPOLIA);
        vm.prank(stranger);
        vm.expectRevert(OsusuReactive.NotOwner.selector);
        fresh.setHub(hub);
        vm.expectRevert(OsusuReactive.HubAlreadySet.selector);
        rc.setHub(stranger);
    }

    function test_react_acceptsOnlyTheSystemContract() public {
        IReactive.LogRecord memory rec = _record(hub, PAID, 1, 1, abi.encode(4, 4, block.timestamp));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, stranger, SYSTEM));
        rc.react(rec);
    }

    // ------------------------------------------------------------ asking

    function test_theLastPayment_asksAtOnce_andEarlierPaymentsDoNot() public {
        uint256 endsAt = block.timestamp + 180;
        _paid(7, 2, 1, 4, endsAt);
        _paid(7, 2, 3, 4, endsAt);
        assertEq(sys.requestCount(), 0);
        _paid(7, 2, 4, 4, endsAt);
        assertEq(sys.requestCount(), 1);
        _assertAsked(0, 7, 2);
    }

    function test_theClock_asksWhenTimeIsUp_onceThenWithGrowingGaps() public {
        uint256 endsAt = block.timestamp + 180;
        _opened(1, 1, endsAt);
        assertEq(rc.cronTopic(), CRON100, "a deadline minutes away: the 2-minute clock");
        assertTrue(_sub(block.chainid, CRON_SOURCE, CRON100));

        _tick(CRON100);
        assertEq(sys.requestCount(), 0, "not yet");
        vm.warp(endsAt);
        _tick(CRON100);
        assertEq(sys.requestCount(), 1, "time is up");
        _assertAsked(0, 1, 1);
        _tick(CRON100);
        assertEq(sys.requestCount(), 1, "no repeat straight away");

        vm.warp(endsAt + 300);
        _tick(CRON100);
        assertEq(sys.requestCount(), 2, "no close seen after 5 minutes: ask again");
        vm.warp(endsAt + 300 + 599);
        _tick(CRON100);
        assertEq(sys.requestCount(), 2, "the next gap is 10 minutes");
        vm.warp(endsAt + 300 + 600);
        _tick(CRON100);
        assertEq(sys.requestCount(), 3);
        (,,, uint8 tries,,) = rc.watchOf(1);
        assertEq(tries, 3);
    }

    function test_aClose_stopsTheWatch_andTheClockWhenNothingIsLeft() public {
        _opened(1, 1, block.timestamp + 180);
        _closed(1, 1);
        assertEq(rc.watched().length, 0);
        assertEq(rc.cronTopic(), 0, "no open round: no billed ticks");
        assertFalse(_sub(block.chainid, CRON_SOURCE, CRON100));
        vm.warp(block.timestamp + 1000);
        _tick(CRON100); // a tick already on its way changes nothing
        assertEq(sys.requestCount(), 0);
    }

    function test_theClock_sleepsWhileTheDeadlineIsFar() public {
        uint256 endsAt = block.timestamp + 30 days;
        _opened(1, 1, endsAt);
        assertEq(rc.cronTopic(), CRON10000, "30 days away: the 3-hour clock");

        vm.warp(endsAt - 5 hours);
        _tick(CRON10000);
        assertEq(rc.cronTopic(), CRON1000, "5 hours away: the 17-minute clock");
        assertFalse(_sub(block.chainid, CRON_SOURCE, CRON10000), "the old clock is dropped");
        assertTrue(_sub(block.chainid, CRON_SOURCE, CRON1000));

        vm.warp(endsAt - 30 minutes);
        _tick(CRON1000);
        assertEq(rc.cronTopic(), CRON100, "30 minutes away: the 2-minute clock");
        vm.warp(endsAt);
        _tick(CRON100);
        assertEq(sys.requestCount(), 1);
        assertEq(sys.subscriptionCount(), 4, "three hub events and exactly one clock");
    }

    function test_theClockThresholds() public {
        _opened(1, 1, block.timestamp + 20_001);
        assertEq(rc.cronTopic(), CRON10000, "over 20,000 s away: the slowest clock");
        _opened(1, 2, block.timestamp + 20_000);
        assertEq(rc.cronTopic(), CRON1000);
        _opened(1, 3, block.timestamp + 2_001);
        assertEq(rc.cronTopic(), CRON1000);
        _opened(1, 4, block.timestamp + 2_000);
        assertEq(rc.cronTopic(), CRON100, "2,000 s or less: the fastest clock this contract uses");
        _opened(1, 5, block.timestamp + 1 days);
        assertEq(rc.cronTopic(), CRON10000, "a day away sleeps");
    }

    function test_theNearestDeadlineSetsTheClock() public {
        _opened(1, 1, block.timestamp + 30 days);
        assertEq(rc.cronTopic(), CRON10000);
        _opened(2, 1, block.timestamp + 180);
        assertEq(rc.cronTopic(), CRON100);
        _closed(2, 1);
        assertEq(rc.cronTopic(), CRON10000, "back to sleep when the near round closes");
    }

    // ------------------------------------------------------------ a cache that heals

    function test_aMissedRoundOpened_isLearntFromAPayment() public {
        uint256 endsAt = block.timestamp + 180;
        _paid(3, 1, 1, 4, endsAt);
        (uint64 round, uint64 e,,,, bool active) = rc.watchOf(3);
        assertEq(round, 1);
        assertEq(e, endsAt);
        assertTrue(active);
        vm.warp(endsAt);
        _tick(CRON100);
        assertEq(sys.requestCount(), 1);
    }

    function test_eventsOutOfOrder_neverRewindTheWatch() public {
        _opened(1, 1, block.timestamp + 180);
        _opened(1, 2, block.timestamp + 360); // round 2 opened in the same transaction that closed round 1
        _closed(1, 1); // arrives after
        (uint64 round,,,,, bool active) = rc.watchOf(1);
        assertEq(round, 2);
        assertTrue(active, "still watching round 2");
        _paid(1, 1, 2, 4, block.timestamp + 180); // a late payment event from round 1
        (round,,,,,) = rc.watchOf(1);
        assertEq(round, 2, "an older round is ignored");
    }

    function test_aLatePaymentEvent_forAClosedRound_doesNotWatchItAgain() public {
        uint256 endsAt = block.timestamp + 180;
        _opened(1, 1, endsAt);
        _closed(1, 1);
        _paid(1, 1, 2, 4, endsAt);
        assertEq(rc.watched().length, 0);
        assertEq(rc.cronTopic(), 0);
    }

    function test_morePaymentsInARound_doNotResetItsRetries() public {
        uint256 endsAt = block.timestamp + 180;
        _opened(1, 1, endsAt);
        vm.warp(endsAt);
        _tick(CRON100);
        _paid(1, 1, 2, 4, endsAt);
        (,, uint64 askedAt, uint8 tries,,) = rc.watchOf(1);
        assertEq(tries, 1);
        assertEq(askedAt, endsAt);
        _tick(CRON100);
        assertEq(sys.requestCount(), 1, "still waits out the retry gap");
    }

    function test_ignoresOtherContractsChainsAndEvents() public {
        address other = makeAddr("other-hub");
        _react(_record(other, PAID, 1, 1, abi.encode(4, 4, block.timestamp)));
        _react(_record(other, OPENED, 1, 1, abi.encode(block.timestamp + 60)));
        IReactive.LogRecord memory wrongChain = _record(hub, PAID, 1, 1, abi.encode(4, 4, block.timestamp));
        wrongChain.chainId = 1;
        _react(wrongChain);
        _react(_record(hub, uint256(keccak256("Something(uint256)")), 1, 1, ""));
        IReactive.LogRecord memory fakeClock = _record(stranger, CRON100, 0, 0, "");
        fakeClock.chainId = block.chainid;
        _react(fakeClock);
        assertEq(sys.requestCount(), 0);
        assertEq(rc.watched().length, 0);
    }

    // ------------------------------------------------------------ limits

    function test_theWatchListIsBounded() public {
        uint256 max = rc.MAX_WATCHED();
        for (uint256 i = 1; i <= max + 1; ++i) {
            _opened(i, 1, block.timestamp + 180);
        }
        assertEq(rc.watched().length, max);
        (,,,,, bool active) = rc.watchOf(max + 1);
        assertFalse(active, "the extra round still closes on its last payment or by hand");
        _paid(max + 1, 1, 4, 4, block.timestamp + 180);
        assertEq(sys.requestCount(), 1, "the last-payment request does not need the watch list");
    }

    function test_oneTickSendsABoundedNumberOfRequests() public {
        for (uint256 i = 1; i <= 6; ++i) {
            _opened(i, 1, block.timestamp + 180);
        }
        vm.warp(block.timestamp + 180);
        _tick(CRON100);
        assertEq(sys.requestCount(), rc.MAX_ASKS_PER_TICK());
        _tick(CRON100);
        assertEq(sys.requestCount(), 6, "the rest go on the next tick");
    }

    // ------------------------------------------------------------ the off switch

    function test_pause_dropsEverySubscription_andResumeRestoresThem() public {
        _opened(1, 1, block.timestamp + 180);
        rc.pause();
        assertEq(sys.subscriptionCount(), 0);
        assertEq(rc.cronTopic(), 0);
        _paid(1, 1, 4, 4, block.timestamp + 180); // anything already on its way is ignored
        assertEq(sys.requestCount(), 0);

        vm.prank(stranger);
        vm.expectRevert(OsusuReactive.NotOwner.selector);
        rc.resume();
        rc.resume();
        assertTrue(_sub(BASE_SEPOLIA, hub, PAID));
        assertEq(rc.cronTopic(), CRON100, "round 1 is still watched");
        assertEq(sys.subscriptionCount(), 4);
    }
}

/// @dev The whole loop on one machine: real hub events relayed into the reactive contract, and its requests
/// delivered back to the hub through a proxy the way Reactive Network does it.
contract FullLoopTest is ReactiveBase {
    uint256 constant AMOUNT = 1e6;
    uint256 constant ROUND = 180;
    MockUSDC usdc;
    MockSystem proxy;
    OsusuHub hub;
    address[] members;
    address stranger = makeAddr("stranger");
    uint256 delivered;

    function setUp() public {
        _installSystem();
        rc = new OsusuReactive(BASE_SEPOLIA); // 1. the reactive contract
        usdc = new MockUSDC();
        proxy = new MockSystem();
        hub = new OsusuHub(IPayable(payable(address(proxy))), address(rc)); // 2. the hub, naming it
        rc.setHub(address(hub)); // 3. point the reactive contract at the hub
        members = [makeAddr("ada"), makeAddr("bayo"), makeAddr("chidi"), makeAddr("dayo")];
        for (uint256 i; i < 4; ++i) {
            usdc.mint(members[i], 100 * AMOUNT);
            vm.prank(members[i]);
            usdc.approve(address(hub), type(uint256).max);
        }
        vm.recordLogs();
    }

    /// @dev Hand every hub log since the last call to the reactive contract, as Reactive Network would.
    function _relay() internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory l = logs[i];
            if (l.emitter != address(hub)) continue;
            uint256 n = l.topics.length;
            _react(
                IReactive.LogRecord({
                    chainId: BASE_SEPOLIA,
                    contractAddress: address(hub),
                    topic0: uint256(l.topics[0]),
                    topic1: n > 1 ? uint256(l.topics[1]) : 0,
                    topic2: n > 2 ? uint256(l.topics[2]) : 0,
                    topic3: n > 3 ? uint256(l.topics[3]) : 0,
                    data: l.data,
                    blockNumber: block.number,
                    opCode: n,
                    blockHash: 0,
                    txHash: 0,
                    logIndex: i
                })
            );
        }
    }

    /// @dev Deliver the reactive contract's new requests through the proxy, with the requester written into the
    /// payload's first slot and the proxy's own share of the gas held back.
    function _deliver() internal returns (uint256 n) {
        for (; delivered < sys.requestCount(); ++delivered) {
            MockSystem.Request memory q = sys.request(delivered);
            assertEq(q.chainId, BASE_SEPOLIA);
            assertEq(q.recipient, address(hub));
            bytes memory p = q.payload;
            address sender = q.sender;
            assembly {
                mstore(add(p, 36), sender)
            }
            vm.prank(address(proxy));
            (bool ok,) = address(hub).call{ gas: q.gasLimit - 130_000 }(p);
            assertTrue(ok, "callback failed");
            ++n;
        }
        _relay();
    }

    function _pay(uint256 id, uint256 i) internal {
        vm.prank(members[i]);
        hub.contribute(id);
        _relay();
    }

    function test_theLoop_lastPaymentClosesTheRound_aDeadlineClosesTheNext_andAStrangerClosesWhenItIsOff() public {
        uint256 id = hub.createCircle("Kano traders", address(usdc), AMOUNT, ROUND, members);
        for (uint256 i; i < 4; ++i) {
            vm.prank(members[i]);
            hub.join(id);
        }
        _relay();
        assertEq(rc.cronTopic(), CRON100, "round 1 is open and watched");

        // Round 1: the last payment triggers the close, with no one pressing anything.
        for (uint256 i; i < 4; ++i) {
            _pay(id, i);
        }
        uint256 adaBefore = usdc.balanceOf(members[0]);
        vm.expectEmit(true, true, true, true, address(hub));
        emit OsusuHub.RoundClosed(id, 1, members[0], 4 * AMOUNT, 4, address(proxy), address(rc), true);
        assertEq(_deliver(), 1);
        assertEq(usdc.balanceOf(members[0]) - adaBefore, 4 * AMOUNT, "ada's pot arrived");
        assertEq(hub.getCircle(id).round, 2);

        // Round 2: chidi never pays. At the deadline the clock asks, and the deposit covers chidi.
        _pay(id, 0);
        _pay(id, 1);
        _pay(id, 3);
        _tick(CRON100);
        assertEq(_deliver(), 0, "not due yet");
        vm.warp(block.timestamp + ROUND);
        uint256 bayoBefore = usdc.balanceOf(members[1]);
        _tick(CRON100);
        assertEq(_deliver(), 1);
        assertEq(usdc.balanceOf(members[1]) - bayoBefore, 4 * AMOUNT, "bayo's full pot, chidi covered");
        assertEq(hub.depositOf(id, members[2]), 0);

        // A duplicated request, delivered again, changes nothing.
        delivered -= 1;
        assertEq(_deliver(), 1);
        assertEq(hub.getCircle(id).round, 3);

        // Round 3: the automation is switched off; a stranger closes the overdue round.
        rc.pause();
        for (uint256 i; i < 4; ++i) {
            _pay(id, i);
        }
        assertEq(_deliver(), 0, "off: no requests");
        uint256 chidiBefore = usdc.balanceOf(members[2]);
        vm.prank(stranger);
        hub.closeRound(id, 3);
        assertEq(usdc.balanceOf(members[2]) - chidiBefore, 4 * AMOUNT, "nothing was stuck");

        // Round 4: back on, and the circle finishes by itself.
        rc.resume();
        _relay();
        for (uint256 i; i < 4; ++i) {
            _pay(id, i);
        }
        assertEq(_deliver(), 1);
        assertTrue(hub.getCircle(id).done);
        assertEq(usdc.balanceOf(address(hub)), 0);
        assertEq(rc.watched().length, 0, "the finished circle is no longer watched");
        assertEq(rc.cronTopic(), 0, "and no clock is billed");
    }
}
