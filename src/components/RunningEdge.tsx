import { getBezierPath, type EdgeProps } from '@xyflow/react';
import type { TaskEdge } from '../domain/graph';

export function RunningEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
}: EdgeProps<TaskEdge>) {
  const [edgePath] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  });

  const opacity = data?.dimmed ? 0.16 : 1;

  return (
    <g style={{ opacity }}>
      <path
        id={id}
        d={edgePath}
        fill="none"
        stroke="#38bdf8"
        strokeWidth={2}
        className="react-flow__edge-path"
      />
      <path
        d={edgePath}
        fill="none"
        stroke="#e0f2fe"
        strokeWidth={2}
        strokeLinecap="round"
        className="running-edge__pulse"
      />
    </g>
  );
}
