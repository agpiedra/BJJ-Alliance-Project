# D3 merge note (must be carried)

B-I35 in `tests/integration/urgent-monitor.test.ts` asserts the 1c5769c behaviour for a generic acceptance-write
failure: M1 **success**. If D2 (`fix/urgent-m2-delivery-visibility`) lands first or together, that run gives M1 `/fail`
`ack=unrecorded`, and B-I35 must expect `["fail"]` with `faults: ["ack=unrecorded"]` — as on the disposable branch
`local/integration-d2-d3` (06d54eb, 59/59). Do not merge D3 alone without accounting for this.
