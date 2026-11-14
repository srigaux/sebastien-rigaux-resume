import type { RecoveryButtons } from './ports'

/** Serializable view model; the Telegram adapter owns delivery. */
export class RecoveryKeyboard implements RecoveryButtons {
  /** Lignes de boutons prêtes à être sérialisées dans un payload Telegram. */
  inline_keyboard: RecoveryButtons['inline_keyboard'] = [[]]

  /** Ajoute un bouton à la ligne courante et permet d’enchaîner la construction du clavier. */
  text(text: string, callback_data: string) {
    this.inline_keyboard.at(-1)!.push({ text, callback_data })
    return this
  }

  /** Commence une nouvelle ligne uniquement si la ligne courante contient déjà un bouton. */
  row() {
    if (this.inline_keyboard.at(-1)!.length) {
      this.inline_keyboard.push([])
    }

    return this
  }
}
