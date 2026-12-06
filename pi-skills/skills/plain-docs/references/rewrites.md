# Rewrite for a different reader

## Status message to a stakeholder

Before: "Following a change to the provider's API, a number of ingestion runs did not complete successfully. Mitigation efforts are currently underway."

After: "Some ingestion runs failed after a change to the provider's API. Mitigation is underway."

Wrong: "The API change delayed delivery, but we fixed it." The source gives the order of events, not the cause or any delivery delay. Mitigation underway is not a fix.

## Method for a business reader

Before: "We utilize a multi-resolution approach for the estimation of evapotranspiration, the transfer of water from soil and plants to the air."

After: "We estimate evapotranspiration, the transfer of water from soil and plants to the air. Our approach uses more than one resolution."

Wrong: "We use satellite data to produce reliable estimates." The source gives neither the data source nor evidence of reliability.

Too far: "We estimate how much water plants need." That drops the named method and changes what the estimate measures.

## Warning for an on-call engineer

Before: "It should be noted that the worker must not be restarted unless the queue is stalled. A restart may disrupt processing."

After: "A restart may disrupt processing. Restart the worker only if the queue is stalled."

Wrong: "If the queue is stalled, restart the worker. A restart will disrupt processing." The source limits when a restart is allowed. It neither requires a restart nor says disruption is certain.
