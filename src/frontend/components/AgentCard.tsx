import React from 'react';
import { ExtensionsCard } from './ExtensionsCard';
import { UsageCard } from './UsageCard';
import type { AvailableModel, ExtensionInfo, SessionStats } from '../types';

interface AgentCardProps {
  models: AvailableModel[];
  activeModelId: string | null;
  onModelsFetched?: (models: AvailableModel[]) => void;
  messageCount: number;
  requestCount: number;
  stats: SessionStats;
  /** Active model's provider — Usage card shows AIC for copilot providers */
  modelProvider?: string | null;
  extensions: ExtensionInfo[];
  /** Compact-context action + aborts — all shown in the Usage card */
  onCompact?: () => void;
  compactDisabled?: boolean;
  compacting?: boolean;
  onAbort?: () => void;
  /** Abort the running compaction — shown in the Usage card while compacting */
  onAbortCompaction?: () => void;
  isStreaming?: boolean;
}

/**
 * "Agent" card: groups the Usage and Extensions sections into a single card,
 * rendered as flat sub-blocks separated by hairlines (see the .agent-card
 * styles). The persona picker lives in the chrome context actions.
 */
export const AgentCard: React.FC<AgentCardProps> = ({
  messageCount, requestCount, stats,
  modelProvider,
  extensions,
  onCompact, compactDisabled, compacting,
  onAbort, onAbortCompaction, isStreaming,
}) => {
  return (
    <div className="card agent-card">
      <div className="card-header">
        <div className="card-title">Agent</div>
      </div>

      <UsageCard messageCount={messageCount} requestCount={requestCount} stats={stats} modelProvider={modelProvider} onCompact={onCompact} compactDisabled={compactDisabled} compacting={compacting} onAbort={onAbort} onAbortCompaction={onAbortCompaction} isStreaming={isStreaming} />
      <ExtensionsCard extensions={extensions} />
    </div>
  );
};
