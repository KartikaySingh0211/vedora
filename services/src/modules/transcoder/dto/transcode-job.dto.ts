export interface TranscodeJobData {
  jobId?: string;
  videoId: string;
  userId: string;
  storageKey: string;
  bucketId?: string;
  resolutions: string[];
  title: string;
  slug: string;
  duration?: number;
  /**
   * Monotonic per-video identity. Echo unchanged in callbacks, including values above three.
   */
  attempt?: number;
  claimedAt?: number;
  /**
   * @deprecated Use `attempt` instead. Retained strictly for backward compatibility deserialization.
   */
  attempts?: number;
}
