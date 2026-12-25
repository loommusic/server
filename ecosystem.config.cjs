// Exporte la configuration PM2 au format CommonJS
module.exports = {
  // Liste des applications managées par PM2
  apps: [
    {
      // Nom du processus affiché dans `pm2 list` et les logs
      name: 'loom-backend',
      // Chemin vers le fichier JavaScript compilé à exécuter
      script: './dist/server.js',
      // Charge automatiquement le fichier .env au démarrage de Node 22
      node_args: '--env-file=.env',
      // Répertoire de travail du processus
      cwd: __dirname,
      // Utilisateur sans privilèges qui exécute l'application
      uid: 'loom',
      gid: 'loom',
      env: { HOME: '/var/lib/loom' },
      // Nombre d'instances (1 obligatoire tant que Loom Connect WS est en mémoire)
      instances: 1,
      // Mode d'exécution fork (adapté à 1 instance avec WebSockets)
      exec_mode: 'fork',
      // Redémarre automatiquement le serveur en cas de crash
      autorestart: true,
      // Désactive le watch de fichiers en production
      watch: false,
      // Redémarre si la consommation RAM dépasse 1 Go
      max_memory_restart: '1G',
      // Charge les variables d'environnement depuis .env en production
      env_production: {
        // Définit l'environnement Node en mode production
        NODE_ENV: 'production',
        // Port d'écoute interne derrière Cloudflare Tunnel
        PORT: 3000,
      },
      // Fichier de sortie des logs standards
      out_file: '/var/log/loom/loom-out.log',
      // Fichier de sortie des logs d'erreurs
      error_file: '/var/log/loom/loom-err.log',
      // Ajoute date/heure devant chaque ligne de log
      time: true,
      // Délai maximal (ms) avant kill forcé lors d'un reload/stop
      kill_timeout: 5000,
    },
  ],
};