import { BaseEdge, getBezierPath, getSmoothStepPath, type EdgeProps } from '@xyflow/react';
import { memo } from 'react';

export type EdgeStyle = 'step' | 'curve';

export const WorkbenchEdge = memo(function WorkbenchEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  selected,
  markerEnd,
  data
}: EdgeProps) {
  const coordinates = { sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition };
  const [path] = data?.lineStyle === 'curve'
    ? getBezierPath(coordinates)
    : getSmoothStepPath({ ...coordinates, borderRadius: 12 });
  return (
    <BaseEdge
      id={id}
      path={path}
      markerEnd={markerEnd}
      interactionWidth={20}
      style={{
        stroke: selected ? '#35d0d8' : '#4a5260',
        strokeWidth: selected ? 2.2 : 1.4
      }}
    />
  );
});
