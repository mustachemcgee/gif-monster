PROJECT=video-to-gif-converter-468817
REGION=us-central1
SERVICE=gif-service
IMAGE="us-central1-docker.pkg.dev/$PROJECT/gifmonster/monster-service:latest"

gcloud config set project $PROJECT
gcloud config set run/region $REGION

gcloud builds submit --tag "$IMAGE"

gcloud run deploy $SERVICE \
  --image "$IMAGE" \
  --region $REGION \
  --allow-unauthenticated \
  --set-env-vars=GCS_BUCKET=gif-maker-ryan-1234567,ALLOWED_ORIGINS=https://gif-monster.com,SIGN_URL_EXPIRES_SECONDS=86400,NODE_ENV=production,FFMPEG_THREADS=2 \
  --cpu=2 --memory=2Gi --concurrency=10 --timeout=600

gcloud run services update-traffic $SERVICE --region=$REGION --to-latest