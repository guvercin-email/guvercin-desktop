const FOCUSABLE = [
  'a[href]', 'area[href]', 'button', 'input', 'select', 'textarea', 'iframe',
  'audio[controls]', 'video[controls]', 'summary', '[tabindex]',
  '[contenteditable="" i]', '[contenteditable="true" i]', '[contenteditable="plaintext-only" i]',
].join(', ')

function isTabbable(element) {
  if (element.matches(':disabled, input[type="hidden"]')
    || element.closest('[inert], [hidden]')) return false

  const view = element.ownerDocument.defaultView
  if (!view || view.getComputedStyle(element).visibility !== 'visible') return false

  for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
    if (view.getComputedStyle(ancestor).display === 'none') return false
    if (ancestor.matches('details:not([open])')) {
      const summary = ancestor.querySelector(':scope > summary')
      if (!summary?.contains(element)) return false
    }
  }

  if (element.hasAttribute('tabindex')) return element.tabIndex >= 0
  if (element.matches('summary')) {
    return element === element.parentElement?.querySelector(':scope > summary')
      && element.parentElement.matches('details')
  }
  if (element.hasAttribute('contenteditable')) {
    return element.getAttribute('contenteditable').toLowerCase() !== 'false'
      && !element.parentElement?.closest('[contenteditable]:not([contenteditable="false" i])')
  }
  return element.tabIndex >= 0 || element.matches('audio[controls], video[controls]')
}

function tabOrder(element) {
  return element.tabIndex > 0 ? element.tabIndex : Number.POSITIVE_INFINITY
}

/** Return the elements in the container's sequential keyboard focus order. */
export function getFocusableElements(container) {
  const elements = Array.from(container.querySelectorAll(FOCUSABLE)).filter(isTabbable)
  return elements.filter((element) => {
    if (!element.matches('input[type="radio"]') || !element.name) return true
    const group = elements.filter((candidate) => candidate.matches('input[type="radio"]')
      && candidate.name === element.name && candidate.form === element.form)
    return element === (group.find((radio) => radio.checked) ?? group[0])
  }).sort((a, b) => tabOrder(a) - tabOrder(b))
}

const trapsByDocument = new WeakMap()

/** Activate immediately and return a cleanup function that restores focus. */
export function createFocusTrap(container, { onEscape } = {}) {
  const document = container.ownerDocument
  const previousFocus = document.activeElement
  let addedTabIndex = false
  const stack = trapsByDocument.get(document) ?? []
  trapsByDocument.set(document, stack)
  stack.push(handleKeyDown)
  let active = true

  function focusContainer() {
    if (!container.hasAttribute('tabindex')) {
      container.setAttribute('tabindex', '-1')
      addedTabIndex = true
    }
    container.focus()
  }

  function handleKeyDown(event) {
    if (stack.at(-1) !== handleKeyDown || event.defaultPrevented || event.isComposing) return

    if (event.key === 'Escape' && onEscape) {
      event.preventDefault()
      if (!event.repeat) onEscape(event)
      return
    }

    if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return
    event.preventDefault()

    const elements = getFocusableElements(container)
    if (elements.length === 0) {
      focusContainer()
      return
    }

    const index = elements.indexOf(document.activeElement)
    const next = event.shiftKey
      ? (index <= 0 ? elements.length - 1 : index - 1)
      : (index + 1) % elements.length
    elements[next].focus()
  }

  document.addEventListener('keydown', handleKeyDown)
  if (!container.contains(previousFocus)) {
    const first = getFocusableElements(container)[0]
    if (first) first.focus()
    else focusContainer()
  }

  return () => {
    if (!active) return
    active = false
    const wasTop = stack.at(-1) === handleKeyDown
    stack.splice(stack.indexOf(handleKeyDown), 1)
    document.removeEventListener('keydown', handleKeyDown)
    if (addedTabIndex && container.getAttribute('tabindex') === '-1') {
      container.removeAttribute('tabindex')
    }
    if (wasTop && previousFocus?.isConnected) previousFocus.focus?.()
  }
}
