import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react';
import * as TabsPrimitive from '@radix-ui/react-tabs';
import * as PopoverPrimitive from '@radix-ui/react-popover';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

/* ── Aurora Action Button ─────────────────────────────────────────────── */
export const actionButtonStyles = cva(
  'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[var(--studio-radius-ctrl)] text-xs font-medium tracking-[0.01em] transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-40 cursor-pointer select-none [&_svg]:shrink-0',
  {
    variants: {
      tone: {
        primary: 'bg-primary text-primary-foreground font-semibold hover:opacity-90 active:scale-[0.98]',
        signal: 'bg-accent text-accent-foreground font-semibold hover:opacity-90 active:scale-[0.98]',
        signalSoft:
          'bg-[var(--studio-signal-soft)] text-[var(--studio-signal-strong)] border border-[var(--studio-signal)]/35 hover:bg-accent hover:text-accent-foreground',
        surface:
          'bg-card text-foreground border border-border hover:border-[var(--studio-border-strong)] hover:bg-secondary/70',
        well: 'bg-secondary text-foreground border border-border hover:border-[var(--studio-border-strong)]',
        ghost: 'text-[var(--studio-fg-soft)] hover:bg-secondary/80 hover:text-foreground',
        veto: 'bg-[var(--studio-veto-soft)] text-[var(--studio-veto)] border border-[var(--studio-veto)]/45',
      },
      density: {
        xs: 'h-6 px-2 text-[11px]',
        sm: 'h-7 px-2.5 text-xs',
        md: 'h-8 px-3 text-xs',
        lg: 'h-9 px-4 text-[13px] font-semibold',
        square: 'h-7 w-7 p-0',
      },
    },
    defaultVariants: {
      tone: 'surface',
      density: 'sm',
    },
  },
);

export interface StudioButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof actionButtonStyles> {}

export function StudioButton({ className, tone, density, type = 'button', ...rest }: StudioButtonProps) {
  return <button type={type} className={cn(actionButtonStyles({ tone, density }), className)} {...rest} />;
}

/* ── Aurora Semantic Tag / Provenance Badge ───────────────────────────── */
export const tagBadgeStyles = cva(
  'inline-flex items-center gap-1 rounded-[var(--studio-radius-badge,999px)] px-2 py-0.5 text-[10.5px] font-mono font-semibold leading-none whitespace-nowrap border tracking-[0.02em]',
  {
    variants: {
      kind: {
        neutral: 'bg-secondary text-[var(--studio-fg-soft)] border-border',
        primary: 'bg-primary text-primary-foreground border-transparent',
        signal: 'bg-[var(--studio-signal-soft)] text-[var(--studio-signal-strong)] border-[var(--studio-signal)]/35',
        save: 'bg-[var(--studio-save-soft)] text-[var(--studio-save)] border-[var(--studio-save)]/30',
        veto: 'bg-[var(--studio-veto-soft)] text-[var(--studio-veto)] border-[var(--studio-veto)]/35',
        vision: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
        web: 'bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/30',
        pending: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/35',
      },
    },
    defaultVariants: {
      kind: 'neutral',
    },
  },
);

export interface StudioBadgeProps
  extends HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof tagBadgeStyles> {}

export function StudioBadge({ className, kind, ...rest }: StudioBadgeProps) {
  return <span className={cn(tagBadgeStyles({ kind }), className)} {...rest} />;
}

/* ── Radix Tabs Styled for Studio Themes ──────────────────────────────── */
export const StudioTabs = TabsPrimitive.Root;

export function StudioTabsList({ className, ...props }: TabsPrimitive.TabsListProps) {
  return (
    <TabsPrimitive.List
      className={cn(
        'inline-flex items-center border-b border-border bg-transparent',
        className,
      )}
      {...props}
    />
  );
}

export function StudioTabsTrigger({ className, ...props }: TabsPrimitive.TabsTriggerProps) {
  return (
    <TabsPrimitive.Trigger
      className={cn(
        'relative inline-flex items-center justify-center gap-1.5 px-2.5 py-2 text-[11.5px] font-medium text-muted-foreground transition-all cursor-pointer select-none whitespace-nowrap border-b-2 border-transparent -mb-px',
        'hover:text-foreground data-[state=active]:text-foreground data-[state=active]:font-semibold data-[state=active]:border-[var(--studio-signal)]',
        className,
      )}
      {...props}
    />
  );
}

export const StudioTabsContent = TabsPrimitive.Content;

/* ── Radix Popover ────────────────────────────────────────────────────── */
export const StudioPopover = PopoverPrimitive.Root;
export const StudioPopoverTrigger = PopoverPrimitive.Trigger;

export function StudioPopoverContent({
  className,
  align = 'end',
  sideOffset = 6,
  ...props
}: PopoverPrimitive.PopoverContentProps) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        align={align}
        sideOffset={sideOffset}
        className={cn(
          'z-50 rounded-[var(--studio-radius-card)] border border-border bg-popover p-2 text-popover-foreground shadow-[var(--studio-shadow-float)] outline-none',
          className,
        )}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
}

/* ── Radix Dialog ─────────────────────────────────────────────────────── */
export const StudioDialog = DialogPrimitive.Root;
export const StudioDialogTrigger = DialogPrimitive.Trigger;
export const StudioDialogClose = DialogPrimitive.Close;

export function StudioDialogContent({
  className,
  children,
  title,
  description,
  ...props
}: DialogPrimitive.DialogContentProps & { title: string; description?: string; children: ReactNode }) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px]" />
      <DialogPrimitive.Content
        className={cn(
          'fixed left-1/2 top-1/2 z-50 w-[min(560px,calc(100vw-2rem))] max-h-[86dvh] -translate-x-1/2 -translate-y-1/2 flex flex-col rounded-[var(--studio-radius-card)] border border-border bg-card text-foreground shadow-[var(--studio-shadow-float)] outline-none overflow-hidden',
          className,
        )}
        {...props}
      >
        <div className="sr-only">
          <DialogPrimitive.Title>{title}</DialogPrimitive.Title>
          {description && <DialogPrimitive.Description>{description}</DialogPrimitive.Description>}
        </div>
        {children}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}
