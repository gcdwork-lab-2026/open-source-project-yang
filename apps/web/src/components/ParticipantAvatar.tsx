import { useEffect, useState } from 'react';
import { getParticipantMeta } from '../agentMeta';
import type { AgentConfig, AgentId, ParticipantId } from '../types';

interface Props {
  id: ParticipantId;
  agents?: Record<AgentId, AgentConfig> | null;
  avatars?: Record<string, string> | null;
  size?: number;
  className?: string;
  title?: string;
  onClick?: () => void;
}

export function ParticipantAvatar({
  id,
  agents,
  avatars,
  size = 32,
  className = '',
  title,
  onClick
}: Props) {
  const meta = getParticipantMeta(id, agents);
  const src = avatars?.[id] ?? null;
  const [imgBroken, setImgBroken] = useState(false);

  useEffect(() => {
    setImgBroken(false);
  }, [src]);

  const showImg = Boolean(src) && !imgBroken;
  const fontSize = Math.max(9, Math.round(size * 0.36));

  const sharedStyle = {
    width: `${size}px`,
    height: `${size}px`,
    fontSize: `${fontSize}px`,
    ...(showImg
      ? { borderColor: meta.border }
      : {
          background: id === 'human' ? 'var(--bg-active)' : meta.soft,
          color: id === 'human' ? 'var(--text-primary)' : meta.color,
          borderColor: id === 'human' ? 'var(--border-strong)' : meta.border
        })
  };

  const inner = showImg ? (
    <img
      src={src!}
      alt={meta.label}
      onError={() => setImgBroken(true)}
      className="h-full w-full object-cover"
    />
  ) : (
    <span className="select-none font-mono font-bold leading-none">{meta.short}</span>
  );

  const baseCls = `relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full border transition ${className}`;

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        title={title ?? `${meta.label}（点击自定义头像）`}
        aria-label={title ?? `${meta.label} 头像`}
        style={sharedStyle}
        className={`${baseCls} cursor-pointer hover:ring-2 hover:ring-[var(--border-strong)]`}
      >
        {inner}
      </button>
    );
  }

  return (
    <span title={title ?? meta.label} style={sharedStyle} className={baseCls}>
      {inner}
    </span>
  );
}
