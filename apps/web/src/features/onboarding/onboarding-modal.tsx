import { useState } from 'react'
import { ImageIcon } from 'lucide-react'
import { Button } from '@garden/ui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@garden/ui/components/ui/dialog'
import { cn } from '@garden/ui/lib/utils'
import { useOnboardingStore } from './onboarding-store'
import { onboardingSteps } from './steps'

/**
 * Centered onboarding modal shown right after a workspace is created: steps on
 * the left, a GIF for the current step on the right. Opened through
 * `useOnboardingStore.start`; renders nothing while closed.
 */
export function OnboardingModal() {
  const open = useOnboardingStore((state) => state.open)
  const close = useOnboardingStore((state) => state.close)
  if (!open) return null
  return <OnboardingDialog onClose={close} />
}

function OnboardingDialog({ onClose }: { onClose: () => void }) {
  const workspaceName = useOnboardingStore((state) => state.workspaceName)
  const [index, setIndex] = useState(0)
  const step = onboardingSteps[index]
  if (!step) return null
  const isFirst = index === 0
  const isLast = index === onboardingSteps.length - 1

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="grid-cols-1 gap-0 overflow-hidden p-0 sm:max-w-4xl md:grid-cols-2"
      >
        {/* Left: step list, current step copy, navigation */}
        <div className="flex min-h-[28rem] flex-col gap-6 p-8">
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">
              {workspaceName ? `${workspaceName} is ready` : 'Workspace ready'}
            </p>
            <DialogTitle className="text-xl font-semibold">
              {step.title}
            </DialogTitle>
            <DialogDescription>{step.description}</DialogDescription>
          </div>

          <ol className="flex flex-col gap-1">
            {onboardingSteps.map((item, i) => (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => setIndex(i)}
                  aria-current={i === index ? 'step' : undefined}
                  className={cn(
                    'flex w-full items-center gap-3 rounded-md px-2 py-2 text-left text-sm',
                    i === index
                      ? 'bg-muted font-medium text-foreground'
                      : 'text-muted-foreground hover:bg-muted/50',
                  )}
                >
                  <span
                    className={cn(
                      'flex size-6 shrink-0 items-center justify-center rounded-full border text-xs',
                      i <= index && 'border-foreground text-foreground',
                    )}
                  >
                    {i + 1}
                  </span>
                  {item.title}
                </button>
              </li>
            ))}
          </ol>

          <div className="mt-auto flex items-center justify-between gap-2">
            <Button variant="ghost" size="sm" onClick={onClose}>
              Skip
            </Button>
            <div className="flex gap-2">
              {!isFirst ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setIndex(index - 1)}
                >
                  Back
                </Button>
              ) : null}
              <Button
                size="sm"
                onClick={() => (isLast ? onClose() : setIndex(index + 1))}
              >
                {isLast ? 'Get started' : 'Next'}
              </Button>
            </div>
          </div>
        </div>

        {/* Right: GIF for the current step */}
        <div className="hidden items-center justify-center bg-muted md:flex">
          {step.media.src ? (
            <img
              key={step.id}
              src={step.media.src}
              alt={step.media.alt}
              className="h-full w-full object-cover"
            />
          ) : (
            <div className="flex flex-col items-center gap-2 text-muted-foreground">
              <ImageIcon className="size-8" />
              <span className="text-xs">GIF placeholder</span>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
