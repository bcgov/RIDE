# ==========================================
# STAGE: Compile patched America/Vancouver and America/Edmonton timezone data
# TEMPORARY STAGE: This is to support the PCT timezone code for America/Vancouver and MDT for America/Edmonton. 
# This is hopefully a temporary patch until the IANA timezone database is updated to include this timezone code.
# ==========================================
FROM alpine:3.24 AS tzbuild
RUN apk add --no-cache build-base curl
WORKDIR /tz

RUN curl -fsSLO https://data.iana.org/time-zones/releases/tzcode2026e.tar.gz \
 && curl -fsSLO https://data.iana.org/time-zones/releases/tzdata2026e.tar.gz \
 && tar -xzf tzcode2026e.tar.gz \
 && tar -xzf tzdata2026e.tar.gz \
 && make zic

# Patch America/Vancouver: Leave PDT intact for pre-Nov 1, change final UTC-7 rule from MST to PCT
RUN sed -i '/^Zone America\/Vancouver/,/^Zone America\/Dawson_Creek/ s/MST/PCT/g' northamerica \
 && grep -q 'PCT' northamerica

# Patch America/Edmonton: Change final UTC-6 rule from CST to MDT
RUN sed -i '/^Zone America\/Edmonton/,/^# British Columbia/ s/CST/MDT/g' northamerica \
 && grep -q 'MDT' northamerica

RUN ./zic -b fat -d /out -L /dev/null northamerica


# Use an official Python runtime as a parent image
FROM python:3.15-slim

# Install Python Package Libraries
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y \
      binutils \
      build-essential \
      unixodbc-dev \
      libproj-dev \
      gdal-bin \
      curl \
      ca-certificates \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/*

# --- Temporary timezone patch for Vancouver and Edmonton Timezones --- 
COPY --from=tzbuild /out/America/Vancouver /usr/share/zoneinfo/America/Vancouver
COPY --from=tzbuild /out/America/Edmonton  /usr/share/zoneinfo/America/Edmonton
# --- End Temporary timezone patch for Vancouver and Edmonton Timezones --- 

RUN curl -fsSL https://packages.microsoft.com/keys/microsoft.asc | gpg --dearmor > /usr/share/keyrings/microsoft-prod.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/microsoft-prod.gpg] https://packages.microsoft.com/debian/12/prod bookworm main" > /etc/apt/sources.list.d/mssql-release.list \
 && apt-get update \
 && ACCEPT_EULA=Y apt-get install -y --no-install-recommends msodbcsql18 \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/*

# Adding webapp directory to make absolute filepaths consistent across services
WORKDIR /app/webapp

# Install Python dependencies
COPY ./src/webapp/requirements /app/webapp/requirements
RUN pip install --no-cache-dir -r requirements/base.txt

# --- Temporary timezone patch for Vancouver and Edmonton Timezones --- 
COPY --from=tzbuild /out/America/Vancouver /usr/share/zoneinfo/America/Vancouver
COPY --from=tzbuild /out/America/Edmonton  /usr/share/zoneinfo/America/Edmonton
# --- End Temporary timezone patch for Vancouver and Edmonton Timezones --- 

COPY ./compose/webapp/entrypoint /
RUN sed -i 's/\r$//g' /entrypoint && chmod +x /entrypoint

COPY ./compose/webapp/leader-election.py /
RUN sed -i 's/\r$//g' /leader-election.py && chmod +x /leader-election.py

COPY ./compose/webapp/start.sh /
RUN sed -i 's/\r$//g' /start.sh && chmod +x /start.sh

COPY ./compose/webapp/start_openshift.sh /
RUN sed -i 's/\r$//g' /start_openshift.sh && chmod +x /start_openshift.sh

COPY ./compose/webapp/start_tasks.sh /
RUN sed -i 's/\r$//g' /start_tasks.sh && chmod +x /start_tasks.sh

COPY ./compose/webapp/start_tasks_openshift.sh /
RUN sed -i 's/\r$//g' /start_tasks_openshift.sh && chmod +x /start_tasks_openshift.sh

# Add the rest of the code
COPY ./src/webapp /app/webapp

# seed_data fills a database with sample data. Only dev and PR preview builds
# pass INCLUDE_SEED_DATA=true; test and UAT images leave it out, and prod
# deploys the UAT image, so prod never has the command
ARG INCLUDE_SEED_DATA=false
RUN if [ "$INCLUDE_SEED_DATA" != "true" ]; then \
      rm -f apps/events/management/commands/seed_data.py \
            apps/events/tests/test_seed_data.py; \
    fi
COPY ./compose/webapp/.vimrc /
COPY ./compose/webapp/.vimrc /root

# Create static and media folders with rw permissions
RUN mkdir -p /app/static && chgrp -R 0 /app/static && chmod -R g=u /app/static && chmod 775 /app/static
RUN mkdir -p /app/media && chgrp -R 0 /app/media && chmod -R g=u /app/media && chmod 775 /app/media


ARG DEBUG_BUILD=false

# Add debugging tools into builds if enabled
RUN if [ "$DEBUG_BUILD" = "true" ]; then \
      apt-get update && \
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        jq \
        vim \
        procps \
        dnsutils \
        less && \
      rm -rf /var/lib/apt/lists/*; \
    fi
ENTRYPOINT ["/entrypoint"]

# Make port 8000 available for the app
EXPOSE 8000
