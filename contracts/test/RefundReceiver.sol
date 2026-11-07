// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;
import {SLARefund} from "../SLARefund.sol";
contract RefundReceiver {
    SLARefund public immutable target;
    bool public rejectPayment = true;
    bool public reenter;
    bool public reentrySucceeded;
    uint256 public orderId;
    constructor(SLARefund t) { target = t; }
    function buy(uint256 w) external payable { orderId = target.purchase{value:msg.value}(w); }
    function cancel() external { target.cancelOrder(orderId); }
    function recipient(address a) external { target.setRecipient(orderId,a); }
    function mode(bool reject_,bool reenter_) external { rejectPayment = reject_; reenter = reenter_; }
    receive() external payable {
        require(!rejectPayment,"reject");
        if (reenter) { (reentrySucceeded,) = address(target).call(abi.encodeCall(target.payRefund,(orderId))); }
    }
}
