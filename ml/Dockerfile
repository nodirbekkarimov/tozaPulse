FROM python:3.11-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch torchvision && \
    pip install --no-cache-dir -r requirements.txt
COPY resnet50_service.py .
EXPOSE 8000
CMD ["uvicorn", "resnet50_service:app", "--host", "0.0.0.0", "--port", "8000"]
