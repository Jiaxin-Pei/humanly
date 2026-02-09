import fs from 'fs-extra'
import path from 'path'
import crypto from 'crypto'
import { Readable } from 'stream'
import { Storage, Bucket } from '@google-cloud/storage'
import { AppError } from '../middleware/error-handler'
import { env } from '../config/env'

/**
 * Paper Storage Service
 * Supports Google Cloud Storage for production (Cloud Run) and local filesystem for development.
 * When GCS_BUCKET_NAME is set, uses GCS. Otherwise falls back to local disk.
 */
export class PaperStorageService {
  private static storageDir = process.env.PAPER_STORAGE_DIR || path.join(__dirname, '../../storage/papers')
  private static gcsStorage: Storage | null = null
  private static gcsBucket: Bucket | null = null

  private static useGcs(): boolean {
    return !!env.gcsBucketName
  }

  private static getGcsBucket(): Bucket {
    if (!this.gcsBucket) {
      const options: Record<string, string> = {}
      if (env.gcsProjectId) options.projectId = env.gcsProjectId
      if (env.gcsKeyFilePath) options.keyFilename = env.gcsKeyFilePath

      this.gcsStorage = new Storage(options)
      this.gcsBucket = this.gcsStorage.bucket(env.gcsBucketName!)
    }
    return this.gcsBucket
  }

  private static toGcsKey(paperId: string, checksum: string): string {
    return `papers/${paperId}/${checksum}.pdf`
  }

  // Initialize storage directory (local mode only)
  static async init(): Promise<void> {
    if (!this.useGcs()) {
      await fs.ensureDir(this.storageDir)
    }
  }

  // Store a PDF file and return storage path + checksum
  static async store(file: Buffer, paperId: string): Promise<{
    storagePath: string
    checksum: string
    fileSize: number
  }> {
    // Calculate SHA-256 checksum
    const checksum = crypto
      .createHash('sha256')
      .update(file)
      .digest('hex')

    if (this.useGcs()) {
      const gcsKey = this.toGcsKey(paperId, checksum)
      const bucket = this.getGcsBucket()
      const gcsFile = bucket.file(gcsKey)

      await gcsFile.save(file, {
        contentType: 'application/pdf',
        metadata: {
          paperId,
          checksum,
        },
      })

      return {
        storagePath: gcsKey,
        checksum,
        fileSize: file.length,
      }
    }

    // Local storage fallback
    await this.init()
    const paperDir = path.join(this.storageDir, paperId)
    await fs.ensureDir(paperDir)

    const filename = `${checksum}.pdf`
    const storagePath = path.join(paperDir, filename)
    await fs.writeFile(storagePath, file)

    return {
      storagePath,
      checksum,
      fileSize: file.length,
    }
  }

  // Get a readable stream for a paper
  static async getStream(storagePath: string): Promise<Readable> {
    if (this.useGcs()) {
      const bucket = this.getGcsBucket()
      const gcsFile = bucket.file(storagePath)

      const [exists] = await gcsFile.exists()
      if (!exists) {
        throw new AppError(404, 'Paper file not found')
      }

      return gcsFile.createReadStream()
    }

    // Local storage fallback
    const exists = await fs.pathExists(storagePath)
    if (!exists) {
      throw new AppError(404, 'Paper file not found')
    }

    const realPath = await fs.realpath(storagePath)
    const realStorageDir = await fs.realpath(this.storageDir)
    if (!realPath.startsWith(realStorageDir)) {
      throw new AppError(403, 'Invalid file path')
    }

    return fs.createReadStream(storagePath)
  }

  // Get file buffer (for smaller operations)
  static async getBuffer(storagePath: string): Promise<Buffer> {
    if (this.useGcs()) {
      const bucket = this.getGcsBucket()
      const gcsFile = bucket.file(storagePath)

      const [exists] = await gcsFile.exists()
      if (!exists) {
        throw new AppError(404, 'Paper file not found')
      }

      const [contents] = await gcsFile.download()
      return contents
    }

    // Local storage fallback
    const exists = await fs.pathExists(storagePath)
    if (!exists) {
      throw new AppError(404, 'Paper file not found')
    }

    const realPath = await fs.realpath(storagePath)
    const realStorageDir = await fs.realpath(this.storageDir)
    if (!realPath.startsWith(realStorageDir)) {
      throw new AppError(403, 'Invalid file path')
    }

    return fs.readFile(storagePath)
  }

  // Delete a paper file
  static async delete(storagePath: string): Promise<void> {
    if (this.useGcs()) {
      const bucket = this.getGcsBucket()
      const gcsFile = bucket.file(storagePath)

      const [exists] = await gcsFile.exists()
      if (!exists) {
        return // Already deleted
      }

      await gcsFile.delete()
      return
    }

    // Local storage fallback
    const exists = await fs.pathExists(storagePath)
    if (!exists) {
      return // Already deleted
    }

    const realPath = await fs.realpath(storagePath)
    const realStorageDir = await fs.realpath(this.storageDir)
    if (!realPath.startsWith(realStorageDir)) {
      throw new AppError(403, 'Invalid file path')
    }

    await fs.remove(storagePath)

    // Clean up empty paper directory
    const paperDir = path.dirname(storagePath)
    const files = await fs.readdir(paperDir)
    if (files.length === 0) {
      await fs.remove(paperDir)
    }
  }

  // Get file size
  static async getFileSize(storagePath: string): Promise<number> {
    if (this.useGcs()) {
      const bucket = this.getGcsBucket()
      const gcsFile = bucket.file(storagePath)

      const [exists] = await gcsFile.exists()
      if (!exists) {
        throw new AppError(404, 'Paper file not found')
      }

      const [metadata] = await gcsFile.getMetadata()
      return Number(metadata.size)
    }

    // Local storage fallback
    const exists = await fs.pathExists(storagePath)
    if (!exists) {
      throw new AppError(404, 'Paper file not found')
    }

    const stats = await fs.stat(storagePath)
    return stats.size
  }

  // Verify file integrity
  static async verifyChecksum(storagePath: string, expectedChecksum: string): Promise<boolean> {
    const buffer = await this.getBuffer(storagePath)
    const actualChecksum = crypto
      .createHash('sha256')
      .update(buffer)
      .digest('hex')

    return actualChecksum === expectedChecksum
  }
}
