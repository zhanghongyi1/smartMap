#import "TencentNativeMap.h"
#include <limits.h>
#import <QMapKit/QMapKit.h>

@interface RestrictionAnnotation : QPointAnnotation
@property (nonatomic, copy) NSString *markerKind;
@end
@implementation RestrictionAnnotation
@end

@interface TencentNativeMap () <QMapViewDelegate>
@property (nonatomic, strong) QMapView *map;
@property (nonatomic, copy) NSArray<NSDictionary *> *reviewPointData;
@property (nonatomic, copy) NSArray<NSDictionary *> *routePathData;
@property (nonatomic, copy) NSArray<QPointAnnotation *> *reviewAnnotations;
@property (nonatomic, copy) NSArray<QPointAnnotation *> *endpointAnnotations;
@property (nonatomic, copy) NSArray<NSArray<NSDictionary *> *> *fenceData;
@property (nonatomic, strong) QPolyline *routeLine;
@property (nonatomic, strong) NSArray<QPolyline *> *fenceLines;
@property (nonatomic, strong) QPointAnnotation *vehicle;
@property (nonatomic) BOOL followRequested;
@property (nonatomic) BOOL userPanned;
@property (nonatomic) BOOL headingUp;
@property (nonatomic) BOOL needsRouteFit;
@property (nonatomic) CFTimeInterval startedAt;
@property (nonatomic) double heading;
@end

@implementation TencentNativeMap

+ (void)revokeConsent {
    [[QMapServices sharedServices] setPrivacyAgreement:NO];
}

- (void)configure:(NSString *)key {
    self.startedAt = CACurrentMediaTime();
    QMapServices *services = [QMapServices sharedServices];
    [services setPrivacyAgreement:YES];
    services.APIKey = key;
    self.map = [[QMapView alloc] initWithFrame:self.bounds];
    self.map.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    self.map.delegate = self;
    self.map.centerCoordinate = CLLocationCoordinate2DMake(40.06, 116.31);
    self.map.zoomLevel = 12;
    self.map.showsScale = YES;
    self.map.rotateEnabled = NO;
    [self addSubview:self.map];
}

- (CLLocationCoordinate2D)coordinate:(NSDictionary *)value {
    return CLLocationCoordinate2DMake([value[@"latitude"] doubleValue], [value[@"longitude"] doubleValue]);
}

- (void)displayFence:(NSArray<NSArray<NSDictionary *> *> *)edges {
    if ([self.fenceData isEqualToArray:edges]) return;
    self.fenceData = [edges copy];
    if (self.fenceLines) [self.map removeOverlays:self.fenceLines];
    NSMutableArray *lines = [NSMutableArray array];
    for (NSArray<NSDictionary *> *edge in edges) {
        if (edge.count < 2) continue;
        CLLocationCoordinate2D coordinates[2] = {[self coordinate:edge[0]], [self coordinate:edge[1]]};
        [lines addObject:[QPolyline polylineWithCoordinates:coordinates count:2]];
    }
    self.fenceLines = lines;
    [self.map addOverlays:lines];
}

- (void)displayRoute:(NSArray<NSDictionary *> *)path reviewPoints:(NSArray<NSDictionary *> *)points {
    BOOL pointsChanged = ![self.reviewPointData isEqualToArray:points];
    BOOL routeChanged = ![self.routePathData isEqualToArray:path];
    if (!pointsChanged && !routeChanged) return;
    if (pointsChanged) {
        if (self.reviewAnnotations.count) [self.map removeAnnotations:self.reviewAnnotations];
        NSMutableArray *reviews = [NSMutableArray arrayWithCapacity:points.count];
        for (NSDictionary *point in points) {
            RestrictionAnnotation *marker = [RestrictionAnnotation new];
            marker.markerKind = point[@"markerKind"] ?: @"permit";
            marker.coordinate = [self coordinate:point];
            marker.title = point[@"name"];
            NSString *reason = point[@"reviewReason"];
            marker.subtitle = [point[@"matched"] boolValue] ? @"待避让" : (reason.length ? reason : @"点位信息");
            [reviews addObject:marker];
        }
        self.reviewPointData = [points copy];
        self.reviewAnnotations = reviews;
        [self.map addAnnotations:reviews];
    }
    if (!routeChanged) return;
    self.routePathData = [path copy];
    if (self.routeLine) [self.map removeOverlay:self.routeLine];
    if (self.endpointAnnotations.count) [self.map removeAnnotations:self.endpointAnnotations];
    self.routeLine = nil;
    NSMutableArray *markers = [NSMutableArray arrayWithCapacity:2];
    if (path.count > 1) {
        NSMutableData *data = [NSMutableData dataWithLength:path.count * sizeof(CLLocationCoordinate2D)];
        CLLocationCoordinate2D *coordinates = data.mutableBytes;
        for (NSUInteger i = 0; i < path.count; i++) coordinates[i] = [self coordinate:path[i]];
        self.routeLine = [QPolyline polylineWithCoordinates:coordinates count:path.count];
        [self.map addOverlay:self.routeLine];
        QPointAnnotation *start = [QPointAnnotation new];
        start.title = @"起点"; start.coordinate = coordinates[0];
        QPointAnnotation *end = [QPointAnnotation new];
        end.title = @"终点"; end.coordinate = coordinates[path.count - 1];
        [markers addObjectsFromArray:@[start, end]];
    }
    self.endpointAnnotations = markers;
    [self.map addAnnotations:markers];
    self.needsRouteFit = self.routeLine != nil && !self.headingUp;
    if (self.needsRouteFit) [self setNeedsLayout];
}

- (void)layoutSubviews {
    [super layoutSubviews];
    if (self.needsRouteFit && !self.headingUp && !CGRectIsEmpty(self.bounds)) {
        self.needsRouteFit = NO;
        [self fitRoute];
    }
}

- (void)fitRoute {
    if (!self.routeLine || CGRectIsEmpty(self.bounds)) return;
    [self.map setVisibleMapRect:self.routeLine.boundingMapRect edgePadding:UIEdgeInsetsMake(40, 35, 35, 35) animated:NO];
}

- (void)setDrivingView:(BOOL)enabled {
    if (self.headingUp == enabled) return;
    self.headingUp = enabled;
    [self resumeFollowing];
    [self.map setCenterOffsetV2:CGPointMake(0.5, enabled ? 0.72 : 0.5) animated:NO];
    [self.map setOverlooking:enabled ? 35 : 0 animated:NO];
    if (!enabled) {
        [self.map setRotation:0 animated:NO];
        [self fitRoute];
    }
}

- (void)setTrafficVisible:(BOOL)visible {
    if (self.map.showsTraffic != visible) self.map.showsTraffic = visible;
}

- (void)moveMarker:(CLLocationCoordinate2D)coordinate heading:(double)heading follow:(BOOL)follow {
    self.heading = heading;
    BOOL hasMarker = self.vehicle != nil;
    if (!hasMarker) self.vehicle = [QPointAnnotation new];
    self.vehicle.coordinate = coordinate;
    if (!hasMarker) [self.map addAnnotation:self.vehicle];
    if (follow && !self.followRequested) self.userPanned = NO;
    if (follow && !self.userPanned) {
        if (!self.followRequested) self.map.zoomLevel = self.headingUp ? 17.5 : 16;
        if (self.headingUp && isfinite(heading)) {
            // QMapView rotates the map clockwise; rotate against travel bearing.
            double rotation = fmod(360 - heading * 180 / M_PI, 360);
            [self.map setRotation:rotation animated:NO];
        }
        [self.map setCenterCoordinate:coordinate animated:NO];
    }
    self.followRequested = follow;
    [self updateVehicleView:[self.map viewForAnnotation:self.vehicle]];
}

- (void)resumeFollowing {
    self.followRequested = NO;
    self.userPanned = NO;
}

- (void)hideMarker {
    if (self.vehicle) [self.map removeAnnotation:self.vehicle];
    self.vehicle = nil;
    self.followRequested = NO;
}

- (void)updateVehicleView:(QAnnotationView *)view {
    UIImageView *arrow = (UIImageView *)[view viewWithTag:42];
    UIView *dot = [view viewWithTag:43];
    BOOL directional = isfinite(self.heading);
    arrow.hidden = !directional;
    dot.hidden = directional;
    if (directional) {
        double rotation = self.headingUp && !self.userPanned ? 0 : self.heading + self.map.rotation * M_PI / 180;
        arrow.transform = CGAffineTransformMakeRotation(rotation);
    }
}

- (QAnnotationView *)mapView:(QMapView *)mapView viewForAnnotation:(id<QAnnotation>)annotation {
    if (annotation == self.vehicle) {
        QAnnotationView *view = [[QAnnotationView alloc] initWithAnnotation:annotation reuseIdentifier:nil];
        view.bounds = CGRectMake(0, 0, 28, 28);
        UIImageView *arrow = [[UIImageView alloc] initWithFrame:view.bounds];
        arrow.tag = 42;
        arrow.image = [UIImage systemImageNamed:@"location.north.fill"];
        arrow.tintColor = UIColor.systemBlueColor;
        [view addSubview:arrow];
        UIView *dot = [[UIView alloc] initWithFrame:CGRectMake(6, 6, 16, 16)];
        dot.tag = 43;
        dot.backgroundColor = UIColor.systemBlueColor;
        dot.layer.cornerRadius = 8;
        dot.layer.borderWidth = 2;
        dot.layer.borderColor = UIColor.whiteColor.CGColor;
        [view addSubview:dot];
        [self updateVehicleView:view];
        return view;
    }
    if ([annotation isKindOfClass:RestrictionAnnotation.class]) {
        NSString *kind = ((RestrictionAnnotation *)annotation).markerKind;
        UIColor *color = [UIColor colorWithRed:0.90 green:0.11 blue:0 alpha:1];
        NSString *label = @"进京证";
        if ([kind isEqualToString:@"peak"]) { color = [UIColor colorWithRed:1 green:0.59 blue:0.12 alpha:1]; label = @"早晚高峰"; }
        else if ([kind isEqualToString:@"both"]) { color = [UIColor colorWithRed:0.22 green:0.40 blue:1 alpha:1]; label = @"进京证和早晚高峰"; }
        else if ([kind isEqualToString:@"recent"]) { color = UIColor.blackColor; label = @"48小时内更新"; }
        QAnnotationView *view = [[QAnnotationView alloc] initWithAnnotation:annotation reuseIdentifier:nil];
        view.canShowCallout = YES;
        static NSCache<NSString *, UIImage *> *pinImages;
        static dispatch_once_t onceToken;
        dispatch_once(&onceToken, ^{ pinImages = [NSCache new]; });
        UIImage *pin = [pinImages objectForKey:kind];
        if (!pin) {
        pin = [[[UIGraphicsImageRenderer alloc] initWithSize:CGSizeMake(20, 30)] imageWithActions:^(UIGraphicsImageRendererContext *context) {
            UIBezierPath *path = [UIBezierPath bezierPath];
            [path moveToPoint:CGPointMake(10, 30)];
            [path addCurveToPoint:CGPointMake(0, 10) controlPoint1:CGPointMake(7, 25) controlPoint2:CGPointMake(0, 17)];
            [path addCurveToPoint:CGPointMake(20, 10) controlPoint1:CGPointMake(0, -3) controlPoint2:CGPointMake(20, -3)];
            [path addCurveToPoint:CGPointMake(10, 30) controlPoint1:CGPointMake(20, 17) controlPoint2:CGPointMake(13, 25)];
            [path closePath]; [color setFill]; [path fill];
        }];
        [pinImages setObject:pin forKey:kind];
        }
        view.image = pin;
        view.centerOffset = CGPointMake(0, -15);
        view.accessibilityLabel = [NSString stringWithFormat:@"%@，%@", annotation.title ?: @"点位", label];
        return view;
    }
    QPinAnnotationView *marker = [[QPinAnnotationView alloc] initWithAnnotation:annotation reuseIdentifier:nil];
    marker.canShowCallout = YES;
    if ([annotation.title isEqualToString:@"起点"]) marker.pinColor = QPinAnnotationColorGreen;
    else if ([annotation.subtitle isEqualToString:@"供复核"]) marker.pinColor = QPinAnnotationColorPurple;
    return marker;
}

- (QOverlayView *)mapView:(QMapView *)mapView viewForOverlay:(id<QOverlay>)overlay {
    if ([self.fenceLines containsObject:overlay]) {
        QPolylineView *boundary = [[QPolylineView alloc] initWithPolyline:(QPolyline *)overlay];
        boundary.strokeColor = UIColor.systemOrangeColor;
        boundary.lineWidth = 3;
        boundary.lineDashPattern = @[@8, @5];
        return boundary;
    }
    if (overlay != self.routeLine) return nil;
    QTexturePolylineView *line = [[QTexturePolylineView alloc] initWithPolyline:self.routeLine];
    line.lineWidth = 9;
    line.drawType = QTextureLineDrawType_ColorLine;
    QSegmentColor *color = [QSegmentColor new];
    color.color = UIColor.systemBlueColor;
    color.startIndex = 0;
    color.endIndex = (int)MIN(self.routeLine.pointCount - 1, (NSUInteger)INT_MAX);
    line.segmentColor = @[color];
    line.drawSymbol = YES;
    line.symbolGap = 50;
    return line;
}

- (void)mapViewFirstRenderDidComplete:(QMapView *)mapView {
    if (self.startedAt > 0) {
        NSLog(@"Tencent map first frame: %.2fs", CACurrentMediaTime() - self.startedAt);
        self.startedAt = 0;
    }
    if (!self.headingUp && !self.followRequested) [self fitRoute];
    if (self.onReady) self.onReady();
}
- (void)mapViewAuthentication:(QMapView *)mapView didFailWithError:(NSError *)error {
    NSLog(@"Tencent map authentication: %@ %ld", error.domain, (long)error.code);
    if (self.onFailure) self.onFailure();
}
- (void)mapViewDidFailLoadingMap:(QMapView *)mapView withError:(NSError *)error {
    NSLog(@"Tencent map load: %@ %ld", error.domain, (long)error.code);
    if (self.onFailure) self.onFailure();
}
- (void)mapView:(QMapView *)mapView regionWillChangeAnimated:(BOOL)animated gesture:(BOOL)gesture {
    if (gesture) self.userPanned = YES;
}
@end
