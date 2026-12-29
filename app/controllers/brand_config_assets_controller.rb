# frozen_string_literal: true

# Serves brand variables from the database when the generated file is not
# available on the local filesystem (for example, across Vercel services).
class BrandConfigAssetsController < ActionController::Base
  def show
    raise ActiveRecord::RecordNotFound unless params[:checksum] == BrandableCSS.default_variables_md5

    brand_config = BrandConfig.find_by!(md5: params[:md5])
    body = case params[:format]
           when "css" then brand_config.to_css
           when "js" then brand_config.to_js
           when "json" then brand_config.to_json
           end

    response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    render plain: body, content_type: params[:format]
  end
end
