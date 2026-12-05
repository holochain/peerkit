import type { AgentId, Hash, IDataDistributionPolicy } from "@peerkit/api";

/**
 * Built-in default distribution policy: every node stores every blob.
 *
 * `willStore` always returns `true`, so the store accepts any blob a peer
 * offers (subject to its size limit). Apps replace this with a policy that
 * scopes storage, e.g. by hash-based routing.
 */
export class FullReplicationPolicy implements IDataDistributionPolicy {
  willStore(_peerId: AgentId, _blobHash: Hash): boolean {
    return true;
  }
}
