/** Longest side of a photo sent for reading: sharp enough for a flyer's small print, a few hundred KB as JPEG. */
const MAX_SIDE = 1600

/**
 * A photo shrunk on the phone and encoded for the server: JPEG, at most MAX_SIDE pixels on its longest side. Throws a
 * user-facing message if the browser can't open it (some HEIC photos outside Safari).
 */
export async function shrinkPhoto(file: Blob): Promise<{ data: string; type: 'image/jpeg' }> {
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error('Couldn’t open that photo. Try a JPEG or PNG, or take a new one')
  })
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(bitmap.width * scale)
  canvas.height = Math.round(bitmap.height * scale)
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  bitmap.close()
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85))
  if (!blob) throw new Error('Couldn’t read that photo. Try another')
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return { data: btoa(binary), type: 'image/jpeg' }
}
