import { useCallback, useEffect, useRef, useState } from 'react'

// Voice for Ask WalkPSU, through the browser's own speech recognition and speech synthesis (Chrome, Edge, and Safari
// have both). Recognition may send the audio to the browser maker's servers; WalkPSU only ever gets the words.

type Recognition = {
  lang: string
  interimResults: boolean
  continuous: boolean
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
  start: () => void
  abort: () => void
}
type RecognitionClass = new () => Recognition

const RecognitionImpl: RecognitionClass | undefined =
  typeof window === 'undefined' ? undefined : ((window as unknown as Record<string, RecognitionClass | undefined>).SpeechRecognition ?? (window as unknown as Record<string, RecognitionClass | undefined>).webkitSpeechRecognition)

/** Whether this browser can listen. Without it the mic button stays hidden. */
export const canListen = !!RecognitionImpl
const canSpeak = typeof window !== 'undefined' && 'speechSynthesis' in window

/**
 * Listening (one utterance at a time) and speaking replies aloud. `listen` calls `onHeard` with what's heard so far
 * and `onDone` with the final words (nothing if it heard nothing). `speak` reads a reply; `stopSpeaking` cuts it off.
 */
export function useSpeech() {
  const [listening, setListening] = useState(false)
  const [speaking, setSpeaking] = useState(false)
  const recognition = useRef<Recognition | null>(null)

  const listen = useCallback((onHeard: (text: string) => void, onDone: (text: string) => void, onError: (message: string) => void) => {
    if (!RecognitionImpl || recognition.current) return
    if (canSpeak) speechSynthesis.cancel()
    const r = new RecognitionImpl()
    r.lang = 'en-US'
    r.interimResults = true
    r.continuous = false
    let heard = ''
    r.onresult = (e) => {
      heard = Array.from(e.results, (result) => result[0].transcript).join('')
      onHeard(heard)
    }
    r.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') onError('Allow the microphone to ask by voice')
      else if (e.error !== 'no-speech' && e.error !== 'aborted') onError('Couldn’t hear that. Try again or type it')
    }
    r.onend = () => {
      recognition.current = null
      setListening(false)
      onDone(heard.trim())
    }
    recognition.current = r
    setListening(true)
    r.start()
  }, [])

  const stopListening = useCallback(() => recognition.current?.abort(), [])

  const speak = useCallback((text: string) => {
    if (!canSpeak || !text) return
    speechSynthesis.cancel()
    const utterance = new SpeechSynthesisUtterance(text)
    utterance.lang = 'en-US'
    utterance.onstart = () => setSpeaking(true)
    utterance.onend = utterance.onerror = () => setSpeaking(false)
    speechSynthesis.speak(utterance)
  }, [])

  const stopSpeaking = useCallback(() => {
    if (canSpeak) speechSynthesis.cancel()
    setSpeaking(false)
  }, [])

  // Leaving the map stops both.
  useEffect(
    () => () => {
      recognition.current?.abort()
      if (canSpeak) speechSynthesis.cancel()
    },
    [],
  )

  return { listening, speaking, listen, stopListening, speak, stopSpeaking }
}
