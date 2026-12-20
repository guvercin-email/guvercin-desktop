import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState } from 'react'
import {
  applyThemePreference,
  getAvailableThemes,
  getStoredThemePreference,
  listenToSystemThemeChanges,
  setStoredThemePreference,
} from '../theme/themeManager.js'

const ThemeContext = createContext(null)

export function ThemeProvider({ children }) {
  const [themeMode, setThemeModeState] = useState(() => getStoredThemePreference().mode)
  const [themeName, setThemeNameState] = useState(() => getStoredThemePreference().name)
  const [availableThemes, setAvailableThemes] = useState(() => [])

  const refreshThemes = useCallback(async () => {
    const names = await getAvailableThemes()
    setAvailableThemes(names)
  }, [])

  const apply = useCallback(async (nextMode, nextName) => {
    const pref = { mode: nextMode, name: nextName }
    setStoredThemePreference(nextMode, nextName)
    await applyThemePreference(pref)
  }, [])

  const setThemeMode = useCallback(async (mode) => {
    const nextMode = mode || 'system'
    setThemeModeState(nextMode)
    await apply(nextMode, getStoredThemePreference().name)
  }, [apply])

  const setThemeName = useCallback(async (name) => {
    const nextName = name || 'light'
    setThemeNameState(nextName)
    await apply(getStoredThemePreference().mode, nextName)
  }, [apply])

  useLayoutEffect(() => {
    const applyCurrentTheme = async () => {
      const pref = getStoredThemePreference()
      setThemeModeState(pref.mode)
      setThemeNameState(pref.name)
      try {
        await applyThemePreference(pref)
      } catch (error) {
        console.warn('[ThemeContext] Failed to apply theme:', error)
      }
    }

    void refreshThemes()
    void applyCurrentTheme()
    const unsubscribe = listenToSystemThemeChanges(() => {
      if (getStoredThemePreference().mode === 'system') void applyCurrentTheme()
    })
    window.addEventListener('guvercin-theme-changed', applyCurrentTheme)
    return () => {
      unsubscribe()
      window.removeEventListener('guvercin-theme-changed', applyCurrentTheme)
    }
  }, [refreshThemes])

  const value = useMemo(() => ({
    themeMode,
    themeName,
    availableThemes,
    refreshThemes,
    setThemeMode,
    setThemeName,
  }), [availableThemes, refreshThemes, setThemeMode, setThemeName, themeMode, themeName])

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export function useTheme() {
  const ctx = useContext(ThemeContext)
  if (!ctx) throw new Error('useTheme must be used within ThemeProvider')
  return ctx
}
