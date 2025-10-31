require('dotenv').config();
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { S3Client } = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');
const ffmpeg = require('fluent-ffmpeg');

const app = express();

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// CORS pour React
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  next();
});

// Créer le dossier temporaire s'il n'existe pas
const tempDir = path.join(__dirname, 'uploads', 'temp');
if (!fs.existsSync(tempDir)) {
  fs.mkdirSync(tempDir, { recursive: true });
  console.log('📁 Dossier temp créé:', tempDir);
}

// Fonction pour détecter le ContentType
function getVideoContentType(file) {
  // 1. Vérifier si Multer a détecté un type vidéo valide
  if (file.mimetype && file.mimetype.startsWith('video/')) {
    return file.mimetype;
  }

  // 2. Sinon, détecter manuellement selon l'extension
  const ext = file.originalname.toLowerCase().split('.').pop();
  
  const mimeTypes = {
    'mp4': 'video/mp4',
    'mov': 'video/quicktime',
    'webm': 'video/webm',
    'avi': 'video/x-msvideo',
    'mkv': 'video/x-matroska',
    'flv': 'video/x-flv',
    'wmv': 'video/x-ms-wmv',
    'm4v': 'video/x-m4v',
    '3gp': 'video/3gpp',
    'ogv': 'video/ogg',
  };

  return mimeTypes[ext] || 'application/octet-stream';
}

// Configuration Multer
const uploadMiddleware = multer({
  dest: tempDir,
  limits: { 
    fileSize: 25 * 1024 * 1024 * 1024 // 25 GB max
  },
  fileFilter: (req, file, cb) => {
    // Liste des extensions vidéo acceptées
    const allowedExtensions = [
      'mp4', 'mov', 'webm', 'avi', 'mkv', 
      'flv', 'wmv', 'm4v', '3gp', 'ogv'
    ];
    
    const ext = file.originalname.toLowerCase().split('.').pop();
    
    // Vérifier extension OU mime type
    if (allowedExtensions.includes(ext) || file.mimetype.startsWith('video/')) {
      cb(null, true);
    } else {
      cb(new Error(`Format non supporté. Formats acceptés: ${allowedExtensions.join(', ')}`));
    }
  }
});

// Configuration R2
const s3Client = new S3Client({
  region: 'auto',
  endpoint: process.env.R2_ENDPOINT, 
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

// Fonction pour convertir une vidéo en MP4 compatible web
function convertToWebMP4(inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    console.log('🔄 Conversion en MP4 compatible web...');
    
    ffmpeg(inputPath)
      .outputOptions([
        '-c:v libx264',           // Codec vidéo H.264
        '-preset fast',            // Vitesse de conversion
        '-crf 23',                 // Qualité (18-28, 23 = bon équilibre)
        '-c:a aac',                // Codec audio AAC
        '-b:a 128k',               // Bitrate audio
        '-movflags +faststart',    // Optimisation streaming web
        '-pix_fmt yuv420p'         // Format pixel compatible
      ])
      .on('start', (cmd) => {
        console.log('   📹 FFmpeg démarré:', cmd);
      })
      .on('progress', (progress) => {
        if (progress.percent) {
          console.log(`   ⏳ Conversion: ${Math.round(progress.percent)}%`);
        }
      })
      .on('end', () => {
        console.log('   ✅ Conversion terminée!');
        resolve();
      })
      .on('error', (err) => {
        console.error('   ❌ Erreur conversion:', err.message);
        reject(err);
      })
      .save(outputPath);
  });
}

// Route de test
app.get('/', (req, res) => {
  res.json({ 
    status: 'Serveur actif',
    endpoint: '/api/upload-video',
    method: 'POST'
  });
});

// Route d'upload vidéo avec conversion automatique
app.post('/api/upload-video', uploadMiddleware.single('video'), async (req, res) => {
  let fileToUpload = null;
  let convertedFile = null;
  
  try {
    const file = req.file;
    
    if (!file) {
      return res.status(400).json({ 
        success: false,
        error: 'Aucun fichier fourni' 
      });
    }

    console.log(`📤 Upload de "${file.originalname}" (${(file.size / 1024 / 1024).toFixed(2)} MB)`);

    const ext = file.originalname.toLowerCase().split('.').pop();
    let finalPath = file.path;
    let finalName = file.originalname;
    
    // Liste des formats à convertir
    const needsConversion = ['mov', 'avi', 'mkv', 'flv', 'wmv', 'm4v'];
    
    // Convertir si nécessaire
    if (needsConversion.includes(ext)) {
      console.log(`🔄 Format ${ext.toUpperCase()} détecté - Conversion en MP4...`);
      
      // Créer le chemin du fichier converti
      const baseName = path.basename(file.originalname, path.extname(file.originalname));
      const outputPath = path.join(tempDir, `${baseName}_converted.mp4`);
      convertedFile = outputPath;
      
      // Convertir
      await convertToWebMP4(file.path, outputPath);
      
      // Utiliser le fichier converti pour l'upload
      finalPath = outputPath;
      finalName = `${baseName}.mp4`;
      
      console.log(`✅ Vidéo convertie: ${finalName}`);
    } else {
      console.log(`   📹 Format ${ext.toUpperCase()} compatible - Pas de conversion`);
    }

    // Lire le fichier (original ou converti)
    const fileStream = fs.createReadStream(finalPath);
    const fileStats = fs.statSync(finalPath);
    
    // Créer le nom de destination
    const sanitizedName = finalName.replace(/[^a-zA-Z0-9.-]/g, '_');
    const destinationKey = `Eveil_visuel//${sanitizedName}`;
    // const destinationKey = `Studios_Montparnasse//${sanitizedName}`;
    // const destinationKey = `Studios_Montparnasse//${sanitizedName}`;
    // const destinationKey = `Studios_Montparnasse//${sanitizedName}`;
    // const destinationKey = `Waves_Films_Production/serie/guerre_sexe/s1/${sanitizedName}`;
    

    console.log(`☁️  Upload vers R2: ${destinationKey}`);

    // Upload multipart vers R2
    const uploadTask = new Upload({
      client: s3Client,
      params: {
        Bucket: process.env.R2_BUCKET_NAME,
        Key: destinationKey,
        Body: fileStream,
        ContentType: 'video/mp4', // Toujours MP4 après conversion
        ContentDisposition: 'inline', // ✅ Force la lecture dans le navigateur
        CacheControl: 'public, max-age=31536000', // Cache 1 an
      },
      partSize: 100 * 1024 * 1024, // 100 MB par partie
      queueSize: 4,
      leavePartsOnError: false,
    });

    // Suivre la progression de l'upload
    let lastPercent = 0;
    uploadTask.on('httpUploadProgress', (progress) => {
      const percent = Math.round((progress.loaded / fileStats.size) * 100);
      if (percent !== lastPercent && percent % 10 === 0) {
        console.log(`   📊 Upload: ${percent}%`);
        lastPercent = percent;
      }
    });

    // Attendre la fin de l'upload
    const result = await uploadTask.done();
    
    console.log('✅ Upload terminé avec succès!');

    // Construire l'URL publique
    const publicUrl = process.env.R2_PUBLIC_URL 
      ? `${process.env.R2_PUBLIC_URL}/${destinationKey}`
      : `https://videos.djessapi.xyz/${destinationKey}`;

    res.json({
      success: true,
      message: 'Vidéo uploadée avec succès',
      data: {
        key: destinationKey,
        bucket: result.Bucket,
        etag: result.ETag,
        size: fileStats.size,
        originalName: file.originalname,
        finalName: finalName,
        converted: needsConversion.includes(ext),
        contentType: 'video/mp4',
        publicUrl: publicUrl,
        uploadedAt: new Date().toISOString()
      }
    });

  } catch (error) {
    console.error('❌ Erreur:', error);
    
    res.status(500).json({ 
      success: false,
      error: 'Erreur lors de l\'upload',
      details: error.message 
    });
    
  } finally {
    // Nettoyage : supprimer les fichiers temporaires
    try {
      if (req.file && fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
        console.log('🗑️  Fichier original supprimé');
      }
      if (convertedFile && fs.existsSync(convertedFile)) {
        fs.unlinkSync(convertedFile);
        console.log('🗑️  Fichier converti supprimé');
      }
    } catch (cleanupError) {
      console.error('⚠️  Erreur nettoyage:', cleanupError.message);
    }
  }
});

// Fonction utilitaire pour upload manuel
async function uploadLocalVideo(filePath, destinationKey) {
  try {
    if (!fs.existsSync(filePath)) {
      throw new Error(`Fichier non trouvé: ${filePath}`);
    }

    console.log('📤 Début de l\'upload manuel...');

    const fileStream = fs.createReadStream(filePath);
    const fileStats = fs.statSync(filePath);
    
    const uploadTask = new Upload({
      client: s3Client,
      params: {
        Bucket: process.env.R2_BUCKET_NAME,
        Key: destinationKey,
        Body: fileStream,
        ContentType: 'video/mp4',
        ContentDisposition: 'inline',
        CacheControl: 'public, max-age=31536000',
      },
      queueSize: 4,
      partSize: 100 * 1024 * 1024,
      leavePartsOnError: false,
    });

    uploadTask.on('httpUploadProgress', (progress) => {
      const percent = Math.round((progress.loaded / fileStats.size) * 100);
      console.log(`📊 Progression: ${percent}%`);
    });

    const result = await uploadTask.done();
    console.log('✅ Upload manuel réussi!', result);
    return result;

  } catch (error) {
    console.error('❌ Erreur upload manuel:', error);
    throw error;
  }
}

// Démarrage du serveur
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Serveur démarré sur le port ${PORT}`);
  console.log(`📍 Endpoint: http://localhost:${PORT}/api/upload-video`);
  console.log(`\n⚙️  Configuration R2:`);
  console.log(`   Bucket: ${process.env.R2_BUCKET_NAME || '❌ NON CONFIGURÉ'}`);
  console.log(`   Endpoint: ${process.env.R2_ENDPOINT || '❌ NON CONFIGURÉ'}`);
  console.log(`\n🎬 Conversion automatique activée pour: MOV, AVI, MKV, FLV, WMV, M4V`);
});

// Export pour utilisation en module
module.exports = { uploadLocalVideo };