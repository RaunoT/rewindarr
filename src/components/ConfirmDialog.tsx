'use client'

import { ReactNode } from 'react'
import {
  Button,
  Dialog,
  Heading,
  Modal,
  ModalOverlay,
  Text,
} from 'react-aria-components'

type Props = {
  isOpen: boolean
  title: string
  description: ReactNode
  // Below the description, such as who it's about
  children?: ReactNode
  cancelLabel: string
  confirmLabel: string
  onCancel: () => void
  onConfirm: () => void
}

// A question with a safe answer and one that acts: a sheet on phones, a card
// in the middle on wider screens
export default function ConfirmDialog({
  isOpen,
  title,
  description,
  children,
  cancelLabel,
  confirmLabel,
  onCancel,
  onConfirm,
}: Props) {
  return (
    <ModalOverlay
      isOpen={isOpen}
      onOpenChange={(isOpen) => !isOpen && onCancel()}
      isDismissable
      className='sheet-overlay sm:items-center sm:justify-center sm:p-4'
    >
      <Modal className='glass-sheet sheet sheet--dialog'>
        <Dialog role='alertdialog' className='flex flex-col gap-6 outline-none'>
          <div className='grid gap-2'>
            <Heading slot='title' className='text-lg font-semibold'>
              {title}
            </Heading>
            <Text
              slot='description'
              elementType='p'
              className='text-sm text-neutral-300'
            >
              {description}
            </Text>
            {children}
          </div>
          <div className='flex gap-3'>
            <Button
              className='data-focus-visible:focus-ring flex-1 rounded-full px-6 py-2.5 font-semibold ring-1 ring-white/20 transition-colors ring-inset hover:bg-white/10'
              onPress={onCancel}
              // The safe answer, so Enter gives it
              // oxlint-disable-next-line jsx-a11y/no-autofocus
              autoFocus
            >
              {cancelLabel}
            </Button>
            <Button className='button flex-1' onPress={onConfirm}>
              {confirmLabel}
            </Button>
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
