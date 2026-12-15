"use client";

import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip as RechartsTooltip,
} from "recharts";

export interface PlatformGrowthPoint {
  month: string;
  newWorkspaces: number;
  activeWorkspaces: number;
}

export function PlatformGrowthBarChart({
  data,
}: {
  data: PlatformGrowthPoint[];
}) {
  return (
    <ResponsiveContainer width="100%" height="100%">
      <BarChart
        data={data}
        margin={{ top: 10, right: 10, left: -20, bottom: 0 }}
        barGap={6}
      >
        <CartesianGrid
          strokeDasharray="3 3"
          vertical={false}
          stroke="var(--border)"
          opacity={0.4}
        />
        <XAxis
          dataKey="month"
          tickLine={false}
          axisLine={false}
          tick={{ fill: "var(--muted-foreground)", fontSize: 11, fontWeight: 500 }}
        />
        <YAxis
          tickLine={false}
          axisLine={false}
          tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
          allowDecimals={false}
        />
        <RechartsTooltip
          cursor={{ fill: "var(--muted)", opacity: 0.15 }}
          content={({ active, payload, label }) => {
            if (!active || !payload || payload.length === 0) return null;
            return (
              <div className="rounded-xl bg-popover border border-border/80 shadow-lg p-3 text-xs space-y-1.5">
                <p className="font-bold text-foreground">{label}</p>
                <div className="flex items-center justify-between gap-4 text-emerald-600 dark:text-emerald-400">
                  <span className="font-medium">New Workspaces:</span>
                  <span className="font-bold">{payload[0]?.value}</span>
                </div>
                <div className="flex items-center justify-between gap-4 text-indigo-600 dark:text-indigo-400">
                  <span className="font-medium">Total Active:</span>
                  <span className="font-bold">{payload[1]?.value}</span>
                </div>
              </div>
            );
          }}
        />
        <Bar
          dataKey="newWorkspaces"
          name="New Workspaces"
          fill="#10b981"
          radius={[6, 6, 0, 0]}
          maxBarSize={32}
        />
        <Bar
          dataKey="activeWorkspaces"
          name="Total Active Workspaces"
          fill="#6366f1"
          radius={[6, 6, 0, 0]}
          maxBarSize={32}
        />
      </BarChart>
    </ResponsiveContainer>
  );
}
