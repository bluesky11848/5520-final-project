// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @notice Course prototype: one provider, immutable per-window terms, one trusted oracle.
/// @dev Availability is an oracle assertion. No admin can override a finalized result.
contract SLARefund is ReentrancyGuard {
    uint32 public constant SLOT_MASK = (1 << 24) - 1;
    uint64 public constant SLOT_SECONDS = 5;
    uint64 public constant WINDOW_SECONDS = 120;
    uint64 public constant REPORT_GRACE = 60;
    address public immutable provider;
    bool public salesPaused;
    uint256 public reserved;
    uint256 public claimable;
    uint256 public windowCount;
    uint256 public orderCount;

    enum OrderStatus { Live, ClosedNoRefund, RefundDue, Paid }
    enum Reason { None, SLAResult, DataFallback, Cancelled }
    enum Phase { Open, Running, Reporting, Finalized, Cancelled }
    struct Window {
        bytes32 serviceId;
        bytes32 rulesHash;
        uint256 price;
        uint64 startTime;
        uint64 endTime;
        uint64 reportDeadline;
        address oracle;
        uint32 successMask;
        uint32 failureMask;
        uint16 refundBps;
        bool finalized;
        bool cancelled;
        bool usedFallback;
        bytes32 evidenceDigest;
    }
    struct Order {
        address holder;
        uint256 windowId;
        uint256 paidAmount;
        OrderStatus status;
        uint256 refundAmount;
        address recipient;
        Reason reason;
    }
    mapping(uint256 => Window) private windows;
    mapping(uint256 => Order) private orders;
    mapping(uint256 => mapping(address => uint256)) public orderFor;

    error Unauthorized(); error InvalidId(); error InvalidTerms(); error WrongPhase();
    error SalesPaused(); error WrongPrice(); error DuplicateOrder(); error InsufficientCollateral();
    error InvalidReport(); error NoChange(); error UncertainResult(); error AlreadySettled();
    error NoRefund(); error InvalidRecipient(); error TransferFailed();
    event Funded(uint256 amount);
    event WindowCreated(uint256 indexed windowId, uint64 startTime, uint256 price, address oracle);
    event OrderPurchased(uint256 indexed orderId, uint256 indexed windowId, address indexed holder);
    event WindowCancelled(uint256 indexed windowId);
    event ReportSubmitted(uint256 indexed windowId, uint32 successMask, uint32 failureMask, bytes32 evidenceDigest);
    event WindowFinalized(uint256 indexed windowId, uint16 refundBps, bool usedFallback);
    event OrderSettled(uint256 indexed orderId, uint256 refundAmount, Reason reason);
    event RefundPaid(uint256 indexed orderId, address indexed recipient, uint256 amount);
    event RecipientChanged(uint256 indexed orderId, address recipient);
    event ProviderWithdrawal(uint256 amount);
    event SalesPauseChanged(bool paused);

    constructor() { provider = msg.sender; }
    modifier onlyProvider() { if (msg.sender != provider) revert Unauthorized(); _; }
    function fundPool() external payable onlyProvider { emit Funded(msg.value); }
    function getWindow(uint256 id) external view returns (Window memory) { return _window(id); }
    function getOrder(uint256 id) external view returns (Order memory) { return _order(id); }
    function _window(uint256 id) internal view returns (Window storage w) {
        if (id == 0 || id > windowCount) revert InvalidId(); return windows[id];
    }
    function _order(uint256 id) internal view returns (Order storage o) {
        if (id == 0 || id > orderCount) revert InvalidId(); return orders[id];
    }
    function availableToWithdraw() public view returns (uint256) {
        return address(this).balance - reserved - claimable;
    }
    function createWindow(bytes32 serviceId, bytes32 rulesHash, uint256 price, uint64 startTime, address oracle)
        external onlyProvider returns (uint256 id)
    {
        if (serviceId == bytes32(0) || rulesHash == bytes32(0) || price == 0 ||
            price > type(uint256).max / 10000 || oracle == address(0) ||
            startTime < block.timestamp + 30 || startTime > type(uint64).max - WINDOW_SECONDS - REPORT_GRACE)
            revert InvalidTerms();
        id = ++windowCount;
        Window storage w = windows[id];
        w.serviceId = serviceId; w.rulesHash = rulesHash; w.price = price; w.startTime = startTime;
        w.endTime = startTime + WINDOW_SECONDS; w.reportDeadline = w.endTime + REPORT_GRACE; w.oracle = oracle;
        emit WindowCreated(id, startTime, price, oracle);
    }
    function purchase(uint256 windowId) external payable returns (uint256 id) {
        Window storage w = _window(windowId);
        if (salesPaused) revert SalesPaused();
        if (w.cancelled || block.timestamp >= w.startTime) revert WrongPhase();
        if (msg.value != w.price) revert WrongPrice();
        if (orderFor[windowId][msg.sender] != 0) revert DuplicateOrder();
        if (address(this).balance - msg.value < reserved + claimable + w.price) revert InsufficientCollateral();
        reserved += w.price;
        id = ++orderCount;
        orders[id] = Order(msg.sender, windowId, msg.value, OrderStatus.Live, 0, msg.sender, Reason.None);
        orderFor[windowId][msg.sender] = id;
        emit OrderPurchased(id, windowId, msg.sender);
    }
    function cancelOrder(uint256 id) external {
        Order storage o = _order(id);
        if (o.holder != msg.sender) revert Unauthorized();
        if (block.timestamp >= _window(o.windowId).startTime) revert WrongPhase();
        _settle(id, o, o.paidAmount, Reason.Cancelled);
    }
    function cancelWindow(uint256 id) external onlyProvider {
        Window storage w = _window(id);
        if (w.cancelled || block.timestamp >= w.startTime) revert WrongPhase();
        w.cancelled = true; emit WindowCancelled(id);
    }
    function submitReport(uint256 id, uint32 s, uint32 f, bytes32 digest) external {
        Window storage w = _window(id);
        if (msg.sender != w.oracle) revert Unauthorized();
        if (w.cancelled || w.finalized || block.timestamp < w.endTime || block.timestamp >= w.reportDeadline)
            revert WrongPhase();
        if (((s | f) & ~SLOT_MASK) != 0 || (s & f) != 0 || (s & w.successMask) != w.successMask ||
            (f & w.failureMask) != w.failureMask || digest == bytes32(0)) revert InvalidReport();
        if (s == w.successMask && f == w.failureMask) revert NoChange();
        w.successMask = s; w.failureMask = f; w.evidenceDigest = digest;
        emit ReportSubmitted(id, s, f, digest);
    }
    function rate(uint256 failures) public pure returns (uint16) {
        if (failures < 2) return 0;
        if (failures < 6) return 1000;
        if (failures < 12) return 2500;
        return 10000;
    }
    function countBits(uint32 mask) public pure returns (uint256 n) {
        while (mask != 0) { mask &= mask - 1; ++n; }
    }
    function bounds(uint256 id) public view returns (uint16 lower, uint16 upper, uint256 unknown) {
        Window storage w = _window(id);
        uint256 f = countBits(w.failureMask);
        unknown = 24 - countBits(w.successMask) - f;
        return (rate(f), rate(f + unknown), unknown);
    }
    function finalizeWindow(uint256 id) external {
        Window storage w = _window(id);
        if (w.cancelled || w.finalized || block.timestamp < w.endTime) revert WrongPhase();
        (uint16 lower, uint16 upper,) = bounds(id);
        if (lower != upper && block.timestamp < w.reportDeadline) revert UncertainResult();
        w.usedFallback = lower != upper; w.refundBps = upper; w.finalized = true;
        emit WindowFinalized(id, upper, w.usedFallback);
    }
    function settleOrder(uint256 id) external {
        Order storage o = _order(id);
        Window storage w = _window(o.windowId);
        if (w.cancelled) _settle(id, o, o.paidAmount, Reason.Cancelled);
        else {
            if (!w.finalized) revert WrongPhase();
            _settle(id, o, o.paidAmount * w.refundBps / 10000, w.usedFallback ? Reason.DataFallback : Reason.SLAResult);
        }
    }
    function _settle(uint256 id, Order storage o, uint256 amount, Reason reason) internal {
        if (o.status != OrderStatus.Live) revert AlreadySettled();
        reserved -= o.paidAmount; claimable += amount;
        o.refundAmount = amount; o.reason = reason;
        o.status = amount == 0 ? OrderStatus.ClosedNoRefund : OrderStatus.RefundDue;
        emit OrderSettled(id, amount, reason);
    }
    function setRecipient(uint256 id, address recipient) external {
        Order storage o = _order(id);
        if (msg.sender != o.holder) revert Unauthorized();
        if (o.status != OrderStatus.RefundDue) revert NoRefund();
        if (recipient == address(0) || recipient == address(this)) revert InvalidRecipient();
        o.recipient = recipient; emit RecipientChanged(id, recipient);
    }
    function payRefund(uint256 id) external nonReentrant {
        Order storage o = _order(id);
        if (o.status != OrderStatus.RefundDue) revert NoRefund();
        o.status = OrderStatus.Paid; claimable -= o.refundAmount;
        (bool ok,) = o.recipient.call{value:o.refundAmount}("");
        if (!ok) revert TransferFailed();
        emit RefundPaid(id, o.recipient, o.refundAmount);
    }
    function withdrawAvailable(uint256 amount) external onlyProvider nonReentrant {
        if (amount > availableToWithdraw()) revert InsufficientCollateral();
        (bool ok,) = provider.call{value:amount}("");
        if (!ok) revert TransferFailed();
        emit ProviderWithdrawal(amount);
    }
    function setSalesPaused(bool paused) external onlyProvider {
        salesPaused = paused; emit SalesPauseChanged(paused);
    }
    function phase(uint256 id) external view returns (Phase) {
        Window storage w = _window(id);
        if (w.cancelled) return Phase.Cancelled;
        if (w.finalized) return Phase.Finalized;
        if (block.timestamp < w.startTime) return Phase.Open;
        if (block.timestamp < w.endTime) return Phase.Running;
        return Phase.Reporting;
    }
}
