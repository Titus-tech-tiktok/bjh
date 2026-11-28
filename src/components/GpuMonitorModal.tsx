import React from 'react';
import { X, Cpu } from 'lucide-react';

export interface GpuMetrics {
  supported: boolean;
  name: string;
  utilization: number;
  encode: number;
  decode: number;
  memoryUsedGB: number;
  memoryTotalGB: number;
  temperature: number;
  driverVersion: string;
}

interface GpuMonitorModalProps {
  open: boolean;
  onClose: () => void;
  current: GpuMetrics;
  history: {
    util: number[];
    encode: number[];
    memPercent: number[];
  };
}

function GridChart({
  title,
  valueText,
  data,
  strokeColor,
  fillColor,
}: {
  title: string;
  valueText: string;
  data: number[];
  strokeColor: string;
  fillColor: string;
}) {
  const width = 280;
  const height = 96;
  const maxPoints = 60;
  const padded = [
    ...Array(Math.max(0, maxPoints - data.length)).fill(0),
    ...data.slice(-maxPoints),
  ];

  const points = padded
    .map((val, idx) => {
      const x = (idx / (maxPoints - 1)) * width;
      const clamped = Math.max(0, Math.min(100, val));
      const y = height - (clamped / 100) * height;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  const areaPoints = `0,${height} ${points} ${width},${height}`;

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-xs">
        <span className="text-zinc-400">{title}</span>
        <span className="font-mono font-semibold text-zinc-200">{valueText}</span>
      </div>
      <div className="relative rounded-lg border border-amber-500/25 bg-[#090B10] overflow-hidden">
        <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-24 block">
          {[1, 2, 3].map((row) => (
            <line
              key={`h-${row}`}
              x1={0}
              y1={(height / 4) * row}
              x2={width}
              y2={(height / 4) * row}
              stroke="rgba(245, 158, 11, 0.1)"
              strokeWidth="1"
            />
          ))}
          {[1, 2, 3, 4, 5].map((col) => (
            <line
              key={`v-${col}`}
              x1={(width / 6) * col}
              y1={0}
              x2={(width / 6) * col}
              y2={height}
              stroke="rgba(245, 158, 11, 0.1)"
              strokeWidth="1"
            />
          ))}
          <polygon points={areaPoints} fill={fillColor} />
          <polyline
            fill="none"
            stroke={strokeColor}
            strokeWidth="1.75"
            strokeLinejoin="round"
            points={points}
          />
        </svg>
      </div>
    </div>
  );
}

export function GpuMonitorModal({ open, onClose, current, history }: GpuMonitorModalProps) {
  if (!open) return null;

  const memPercent =
    current.memoryTotalGB > 0
      ? Math.round((current.memoryUsedGB / current.memoryTotalGB) * 100)
      : 0;

  return (
    <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
      <div className="w-full max-w-2xl rounded-2xl bg-[#11151E] border border-zinc-800 shadow-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-zinc-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <Cpu className="w-4 h-4 text-amber-400" />
            <span className="font-bold text-sm text-zinc-100">GPU 性能监控</span>
            <span className="text-xs font-mono text-amber-400 bg-amber-500/10 border border-amber-500/20 px-2 py-0.5 rounded">
              {current.name}
            </span>
          </div>
          <button
            onClick={onClose}
            className="text-zinc-400 hover:text-white cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-5">
          <div className="grid grid-cols-2 gap-4">
            <GridChart
              title="3D 总体利用率"
              valueText={`${current.utilization}%`}
              data={history.util}
              strokeColor="#F59E0B"
              fillColor="rgba(245, 158, 11, 0.16)"
            />
            <GridChart
              title="Video Encode"
              valueText={`${current.encode}%`}
              data={history.encode}
              strokeColor="#10B981"
              fillColor="rgba(16, 185, 129, 0.16)"
            />
          </div>

          <GridChart
            title="专用 GPU 内存"
            valueText={`${current.memoryUsedGB} / ${current.memoryTotalGB} GB`}
            data={history.memPercent}
            strokeColor="#A855F7"
            fillColor="rgba(168, 85, 247, 0.16)"
          />

          <div className="pt-4 border-t border-zinc-800/80 grid grid-cols-4 gap-4 text-xs">
            <div>
              <div className="text-zinc-500">利用率</div>
              <div className="text-xl font-mono font-bold text-zinc-100 mt-0.5">
                {current.utilization}%
              </div>
            </div>
            <div>
              <div className="text-zinc-500">视频编码负载</div>
              <div className="text-xl font-mono font-bold text-emerald-400 mt-0.5">
                {current.encode}%
              </div>
            </div>
            <div>
              <div className="text-zinc-500">专用显存</div>
              <div className="text-base font-mono font-semibold text-zinc-100 mt-1">
                {current.memoryUsedGB}/{current.memoryTotalGB} GB
              </div>
            </div>
            <div>
              <div className="text-zinc-500">温度 驱动</div>
              <div className="text-base font-mono font-semibold text-amber-400 mt-1">
                {current.temperature} °C
              </div>
              <div className="text-[11px] font-mono text-zinc-500">{current.driverVersion}</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
