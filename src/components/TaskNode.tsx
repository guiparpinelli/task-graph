import { Handle, Position, type NodeProps } from '@xyflow/react';
import { ExternalLink } from 'lucide-react';
import { type TaskNode as TaskNodeType } from '../domain/graph';
import { extractExternalLinks } from '../domain/links';

export function TaskNode({ data, selected }: NodeProps<TaskNodeType>) {
  const { task, dimmed } = data;
  const primaryLink = extractExternalLinks(task)[0];

  const classes = [
    'task-node',
    `task-node--${task.status}`,
    selected ? 'task-node--selected' : '',
    dimmed ? 'task-node--dimmed' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const metaParts = [task.project, task.mode, task.model].filter(Boolean);

  return (
    <div className={classes}>
      <Handle type="target" position={Position.Top} className="task-handle" />
      <div className="task-node__top">
        <span className={`status-pill status-pill--${task.status}`}>{task.statusLabel}</span>
        {primaryLink && (
          <a
            href={primaryLink.url}
            target="_blank"
            rel="noopener noreferrer"
            className="issue-link"
            title={`Abrir ${primaryLink.label}`}
            onClick={(e) => e.stopPropagation()}
          >
            <span>{primaryLink.label}</span>
            <ExternalLink size={10} aria-hidden="true" />
          </a>
        )}
      </div>

      <div className="task-node__title" title={task.title}>
        {task.title}
      </div>

      {task.description && (
        <p className="task-node__desc" title={task.description}>
          {task.description}
        </p>
      )}

      <div className="task-node__meta">
        <span>{task.model ?? (metaParts.join(' · ') || task.id)}</span>
        {task.status !== 'done' && task.unblocksCount > 0 && (
          <span className="meta-chip meta-chip--unblocks">
            desbloqueia {task.unblocksCount}
          </span>
        )}
      </div>
      <Handle type="source" position={Position.Bottom} className="task-handle" />
    </div>
  );
}
