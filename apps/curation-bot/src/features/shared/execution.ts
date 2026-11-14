import type { Diagnostic } from '@/domain/diagnostic'

/** Durable execution port, implemented by Cloudflare Workflows. */
export type Steps = {
  /** Exécute et mémorise un effet sous un nom déterministe ; son résultat doit être sérialisable. */
  do<T>(
    name: string,
    config: {
      /** Politique du SDK Workflow ; les reprises métier sont pilotées séparément. */
      retries: {
        /** Nombre maximal de répétitions autorisées par cette étape. */
        limit: number
        /** Délai entre les répétitions gérées par le SDK Workflow. */
        delay: string
      }
      /** Durée maximale de l’étape avant son interruption. */
      timeout?: string
    },
    callback: () => Promise<T>
  ): Promise<T>
  /** Planifie une attente durable sans conserver de timer en mémoire dans le Worker. */
  sleep(name: string, duration: number, diagnostic?: Diagnostic): Promise<void>
}
/** Désactive les retries implicites du SDK ; la politique métier gère les délais et le budget de reprise. */
export const stepConfig = {
  retries: { limit: 0, delay: '1 second' },
  timeout: '5 minutes',
} as const
